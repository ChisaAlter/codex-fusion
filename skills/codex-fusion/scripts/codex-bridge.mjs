#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const TIER_TIMEOUT_MS = { high: 240_000, xhigh: 360_000, max: 540_000 };
const VALID_MODES = new Set(["exec", "review", "custom-review", "visual-gate", "review-uncommitted"]);
const GATE_MODES = new Set(["review", "custom-review", "visual-gate"]);
const MAX_VISUAL_IMAGES = 6;
const MAX_GATE_FAILURES = 2;
const MAX_LEDGER_FILES = 80;
const STRIKE_WINDOW_MS = 3 * 60 * 60 * 1000;
const SHARED_DEFAULT_BRANCHES = new Set(["main", "master"]);
const TRANSIENT_NET_RE =
  /(?:502 Bad Gateway|503 Service Unavailable|504 Gateway|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up|connection closed|stream disconnected)/i;

const DEFAULT_GATEWAY_URL = "http://127.0.0.1:3425/backend-api/codex";
const DEFAULT_MODEL = "codex/gpt-6.2-sol";
const DEFAULT_CATALOG_FS_PATH = path.join(os.homedir(), ".codex", "magpie-desktop-models.json");
const DEFAULT_LEDGER_DIR = path.join(os.homedir(), ".gemini", "config", "plugin-data", "codex-fusion");

function getGatewayUrl() {
  if (process.env.CODEX_FUSION_GATEWAY_URL === undefined) return DEFAULT_GATEWAY_URL;
  const val = process.env.CODEX_FUSION_GATEWAY_URL.trim();
  return !val || /^(?:off|none|false)$/i.test(val) ? "" : val;
}

function getModelName() {
  const val = process.env.CODEX_FUSION_MODEL?.trim();
  return val || DEFAULT_MODEL;
}

function getCatalogFsPath() {
  const val = process.env.CODEX_FUSION_CATALOG_PATH?.trim();
  return val ? path.resolve(val) : DEFAULT_CATALOG_FS_PATH;
}

let cachedCodexBinary = null;

function getLedgerDir() {
  const override = process.env.CODEX_FUSION_DATA_DIR;
  return override?.trim() ? path.resolve(override.trim()) : DEFAULT_LEDGER_DIR;
}

function gitRun(cwd, args) {
  return spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true, timeout: 5_000 });
}

export function resolveModernCodexExe() {
  if (cachedCodexBinary) return cachedCodexBinary;
  let candidate = process.env.CODEX_FUSION_CODEX_EXE?.trim() || "";
  if (!candidate && process.platform === "win32") {
    const ps = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "(Get-AppxPackage OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation"],
      { encoding: "utf8", windowsHide: true, timeout: 15_000 }
    );
    if (ps.status === 0 && ps.stdout?.trim()) {
      const p = path.join(ps.stdout.trim(), "app", "resources", "codex.exe");
      if (fs.existsSync(p)) candidate = p;
    }
  }
  if (!candidate) {
    const probe = spawnSync(process.platform === "win32" ? "where.exe" : "which", ["codex"], { encoding: "utf8", windowsHide: true, timeout: 5_000 });
    const first = probe.status === 0 ? String(probe.stdout || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean) : "";
    if (first && fs.existsSync(first)) candidate = first;
  }
  if (!candidate || !fs.existsSync(candidate)) throw new Error("未找到可用的 codex 可执行文件，请安装 Codex Desktop / CLI 或设置 CODEX_FUSION_CODEX_EXE。");
  const verProc = spawnSync(candidate, ["--version"], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
  const verRaw = `${verProc.stdout || ""} ${verProc.stderr || ""}`.trim();
  const m = verRaw.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m || Number(m[1]) * 1e6 + Number(m[2]) * 1e3 + Number(m[3]) < 166_000) {
    throw new Error(`codex.exe 版本过低或无法解析（${verRaw}），要求 >= 0.166.0。`);
  }
  cachedCodexBinary = { codexExe: candidate, codexVersion: verRaw.replace(/^codex-cli\s+/i, "").trim() };
  return cachedCodexBinary;
}

function isCommitAncestor(topLevel, olderOid, newerOid) {
  if (!olderOid || !newerOid) return false;
  return olderOid === newerOid || gitRun(topLevel, ["merge-base", "--is-ancestor", olderOid, newerOid]).status === 0;
}

function resolveGitBriefInfo(cwd) {
  const rev = gitRun(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "HEAD"]);
  if (rev.status !== 0 || !rev.stdout) return null;
  const [topRaw, headRaw] = rev.stdout.trim().split(/\r?\n/);
  if (!topRaw || !headRaw) return null;
  const topLevel = topRaw.replace(/\\/g, "/");
  const headOid = headRaw.trim();

  const br = gitRun(topLevel, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const branch = br.status === 0 && br.stdout?.trim() ? br.stdout.trim() : "detached";

  let anchorOid = headOid;
  for (const baseRef of ["origin/HEAD", "origin/main", "origin/master", "main", "master"]) {
    const mb = gitRun(topLevel, ["merge-base", "HEAD", baseRef]);
    if (mb.status === 0 && mb.stdout?.trim()) {
      anchorOid = mb.stdout.trim();
      break;
    }
  }

  const diffBase = anchorOid || "HEAD";
  const statLine = gitRun(topLevel, ["diff", "--shortstat", diffBase]).stdout?.trim() || "";
  const trackedNames = (gitRun(topLevel, ["diff", "--name-only", diffBase]).stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const untrackedNames = (gitRun(topLevel, ["ls-files", "--others", "--exclude-standard"]).stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const tracked = Number(statLine.match(/(\d+)\s+files?\s+changed/)?.[1] || trackedNames.length);
  const ins = Number(statLine.match(/(\d+)\s+insertions?/)?.[1] || 0);
  const del = Number(statLine.match(/(\d+)\s+deletions?/)?.[1] || 0);
  const untrackedCount = untrackedNames.length;
  const changedFiles = [...new Set([...trackedNames, ...untrackedNames])].sort().slice(0, MAX_LEDGER_FILES);

  return {
    topLevel,
    repoKey: topLevel.toLowerCase(),
    branch,
    headOid,
    anchorOid,
    changedFiles,
    isSmallChange: tracked + untrackedCount > 0 && tracked + untrackedCount <= 5 && ins + del <= 150 && untrackedCount <= 2,
    isLargeChange: tracked + untrackedCount >= 40 || ins + del >= 1500,
  };
}

function hasFileOverlap(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || !b.length) return false;
  const setA = new Set(a);
  return b.some((f) => setA.has(f));
}

export function extractSessionKey(filePath) {
  if (!filePath) return null;
  const norm = String(filePath).replace(/\\/g, "/");
  const m = norm.match(/\/brain\/([0-9a-f-]{8,})\//i);
  return m ? m[1].toLowerCase() : null;
}

export function inspectRecentReviewHistory(gitInfo, currentSessionKey = null) {
  const file = path.join(getLedgerDir(), "scoreboard.jsonl");
  if (!gitInfo || !fs.existsSync(file)) return { consecutiveFailures: 0, consecutiveBlocks: 0, lastBlockOutPath: null };

  const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean).slice(-40);
  let consecutiveFailures = 0, consecutiveBlocks = 0, lastBlockOutPath = null;
  const now = Date.now();
  const isDefaultBranch = SHARED_DEFAULT_BRANCHES.has(String(gitInfo.branch || "").toLowerCase());

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let row;
    try { row = JSON.parse(lines[i]); } catch { continue; }
    if ((row.repoKey || String(row.cwd || "").toLowerCase()) !== gitInfo.repoKey) continue;
    if (!GATE_MODES.has(row.mode)) continue;
    if (now - Date.parse(row.ts || "") > STRIKE_WINDOW_MS) break;

    const rowSessionKey = row.sessionKey || extractSessionKey(row.outPath);
    if (isDefaultBranch && currentSessionKey && rowSessionKey && rowSessionKey !== currentSessionKey) continue;

    const sameAnchor = row.anchorOid ? row.anchorOid === gitInfo.anchorOid : row.headOid === gitInfo.headOid;
    if (!sameAnchor) continue;
    const sameBranch = Boolean(row.branch && row.branch === gitInfo.branch);
    const sameWork = sameBranch || hasFileOverlap(row.changedFiles, gitInfo.changedFiles);
    if (!sameWork) continue;
    if (sameBranch && row.headOid && !isCommitAncestor(gitInfo.topLevel, row.headOid, gitInfo.headOid)) break;

    if (row.ok && row.verdict?.verdict === "PASS") break;
    if (!row.ok || row.verdict?.verdict === "BLOCK") {
      consecutiveFailures += 1;
      if (row.verdict?.verdict === "BLOCK") {
        consecutiveBlocks += 1;
        if (!lastBlockOutPath && row.outPath && fs.existsSync(row.outPath)) lastBlockOutPath = row.outPath;
      }
    }
  }
  return { consecutiveFailures, consecutiveBlocks, lastBlockOutPath };
}

function validateAndFreezeImages(rawImages, tempRoot) {
  if (!rawImages?.length) return [];
  const dir = path.join(tempRoot, "imgs");
  fs.mkdirSync(dir, { recursive: true });
  return rawImages.map((raw, idx) => {
    const abs = path.resolve(raw);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`--image 文件不存在: ${abs}`);
    const ext = path.extname(abs).toLowerCase();
    if (![".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)) throw new Error(`不支持的图像格式 "${ext}": ${abs}`);
    const buf = fs.readFileSync(abs);
    const validMagic =
      (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50) ||
      (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) ||
      (buf.length >= 10 && buf[0] === 0x47 && buf[1] === 0x49) ||
      (buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP");
    if (!validMagic) throw new Error(`文件头魔数非有效图像二进制: ${abs}`);
    const dst = path.join(dir, `img-${idx + 1}${ext}`);
    fs.writeFileSync(dst, buf);
    return { fsPath: dst, sha256: crypto.createHash("sha256").update(buf).digest("hex") };
  });
}

function prepareSingleAgentCatalog(tempRoot) {
  const catalogFsPath = getCatalogFsPath();
  if (!fs.existsSync(catalogFsPath)) return null;
  try {
    const cat = JSON.parse(fs.readFileSync(catalogFsPath, "utf8"));
    for (const mdl of cat?.models || []) {
      delete mdl.multi_agent_version;
      delete mdl.multi_agent_reasoning_effort;
      if (Array.isArray(mdl.experimental_supported_tools)) {
        mdl.experimental_supported_tools = mdl.experimental_supported_tools.filter((t) => !String(t).startsWith("multi_agent"));
      }
    }
    const out = path.join(tempRoot, "catalog.json");
    fs.writeFileSync(out, JSON.stringify(cat), "utf8");
    return out.replace(/\\/g, "/");
  } catch {
    return catalogFsPath.replace(/\\/g, "/");
  }
}

export function extractReviewVerdict(outFilePath) {
  if (!outFilePath || !fs.existsSync(outFilePath)) return null;
  const lines = fs.readFileSync(outFilePath, "utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  const m = lines[lines.length - 1].match(/^<!--\s*gpt-review-verdict:\s*(\{[^\r\n]+\})\s*-->$/i);
  if (!m) return null;
  try {
    const p = JSON.parse(m[1]);
    if (!p || typeof p !== "object" || Array.isArray(p)) return null;
    if ((p.verdict !== "PASS" && p.verdict !== "BLOCK") || !Number.isInteger(p.important) || !Number.isInteger(p.spec_gaps)) return null;
    return { verdict: p.important > 0 || p.spec_gaps > 0 ? "BLOCK" : p.verdict, important: p.important, pre_existing: Number.isInteger(p.pre_existing) ? p.pre_existing : 0, nit: Number.isInteger(p.nit) ? p.nit : 0, spec_gaps: p.spec_gaps };
  } catch { return null; }
}

function buildDeveloperInstructions(mode, isRound2Verify, imageCount, isLargeChange = false) {
  if (!GATE_MODES.has(mode)) return null;
  const highSignalRules = [
    "P0-only 高信噪比审查铁律（禁止过度防御与循环找茬）：",
    "1. 与改动前 HEAD 一致且非本次目标的历史行为一律归 PRE_EXISTING（不阻断），严禁标 IMPORTANT 或 spec_gaps；",
    "2. 当前为 read-only 净室，严禁因无法启动 GUI 或宿主系统设置而判 spec_gaps；",
    "3. 仅对确定性 P0 阻断缺陷（置信度 >= 90：必现运行时崩溃、数据丢失/损坏、真实安全或鉴权绕过、跨文件调用签名断裂、用户显式核心需求未实现、或肉眼立见的严重 UI 不可用/遮挡/贴底 <6px）标 IMPORTANT；",
    "4. 严禁因超出任务威胁模型的红队极端构造（如同进程恶意读取诊断信息、刻意拼错大小写绕过 lint、构造特殊符号链接等假想反例）、非 P0 防御性加固、主观风格或微调细节判 BLOCK，此类仅记 NIT（<= 3，不阻断）；无确定性 P0 缺陷时必须输出 PASS；",
    ...(isLargeChange && !isRound2Verify ? ["5. 当前为大范围变更：请优先聚焦简报列出的核心协议/状态/安全文件，跳过纯机械重命名与单测文件，确保单趟在时限内收敛输出最终裁决。"] : []),
    '最后一行必须且只能输出单行 JSON 注释：<!-- gpt-review-verdict: {"verdict":"PASS","important":0,"pre_existing":0,"nit":0,"spec_gaps":0} -->（仅存在确定性 P0 时 important/spec_gaps > 0 且 verdict 填 "BLOCK"）。',
  ].join("\n");

  if (isRound2Verify) {
    return [
      `你是第 2 轮（最终闭集轮）P0 核销审查官${imageCount >= 2 ? `（含 ${imageCount} 张更新后对照图）` : ""}。`,
      "输入顶部附有【第 1 轮阻断报告】。你的职责严格锁定为：① 核销第 1 轮列出的确定性 P0 阻断项是否已修妥；② 检查本次修补自身是否引入直接崩溃。",
      "严禁移动球门：禁止在第 1 轮已存在代码或新边缘假设上发散新议题！第 1 轮 P0 已修妥且无新引入致命错误时必须输出 PASS。",
      highSignalRules,
    ].join("\n\n");
  }
  if (imageCount >= 2) {
    return [
      `你是代码 + 多模态视觉单趟联合终审官（已挂载 ${imageCount} 张图：图 1 为锁定原型基准，图 2+ 为真实应用窗口截图）。`,
      "在同一趟审查中核验：① 本次变更的核心逻辑正确性；② 图 2+ 相对图 1 是否存在肉眼立见的严重几何破版（遮挡不可用、裁切丢失、底栏贴底 <6px、隐形节点推歪对齐），忽略像素级微小差异。",
      highSignalRules,
    ].join("\n\n");
  }
  return ["你是高信噪比单趟代码终审官。聚焦审查本次代码变更的确定性 P0 缺陷与核心需求完成度。", highSignalRules].join("\n\n");
}

export function runCodexBridge(options = {}) {
  const requestedTier = options.tier || "high";
  const mode = options.mode || "exec";
  const resolvedCwd = path.resolve(options.cwd || process.cwd());
  const briefPath = options.briefPath ?? options.brief ?? null;
  const outPath = options.outPath ?? options.out ?? null;
  const prevReviewPath = options.prevReviewPath ?? options.prevReview ?? null;
  const rawImages = Array.isArray(options.images) ? options.images : [];

  if (!TIER_TIMEOUT_MS[requestedTier]) throw new Error(`非法 --tier "${requestedTier}"`);
  if (!VALID_MODES.has(mode)) throw new Error(`非法 --mode "${mode}"`);
  if (!outPath) throw new Error("必须指定 --out <outFile>");
  if (!fs.existsSync(resolvedCwd)) throw new Error(`--cwd 不存在: ${resolvedCwd}`);

  const isGateMode = GATE_MODES.has(mode);
  if (mode === "visual-gate" && (rawImages.length < 2 || rawImages.length > MAX_VISUAL_IMAGES)) {
    throw new Error(`--mode visual-gate 须传 2~${MAX_VISUAL_IMAGES} 张截图（当前 ${rawImages.length} 张）。`);
  }
  if ((mode === "review" || mode === "custom-review") && (rawImages.length === 1 || rawImages.length > MAX_VISUAL_IMAGES)) {
    throw new Error(`--mode ${mode} 传图时须传 2~${MAX_VISUAL_IMAGES} 张（原型 + 实机图）；纯代码审查请传 0 张图。`);
  }
  if (mode === "review-uncommitted" && rawImages.length > 0) throw new Error("--mode review-uncommitted 不支持 --image。");

  let briefText = "";
  if (briefPath) {
    const absBrief = path.resolve(briefPath);
    if (!fs.existsSync(absBrief)) throw new Error(`--brief 不存在: ${absBrief}`);
    briefText = fs.readFileSync(absBrief, "utf8");
  }
  if (mode !== "review-uncommitted" && !briefText.trim()) throw new Error(`--mode ${mode} 必须提供非空 --brief 文件。`);

  const resolvedOutPath = path.resolve(outPath);
  const outNorm = resolvedOutPath.replace(/\\/g, "/");
  fs.mkdirSync(path.dirname(resolvedOutPath), { recursive: true });

  const gitInfo = resolveGitBriefInfo(resolvedCwd);
  const currentSessionKey = extractSessionKey(outNorm);
  const history = isGateMode ? inspectRecentReviewHistory(gitInfo, currentSessionKey) : { consecutiveFailures: 0, consecutiveBlocks: 0, lastBlockOutPath: null };

  if (isGateMode && history.consecutiveFailures >= MAX_GATE_FAILURES) {
    const msg = [
      "# [codex-fusion 2 次未收敛硬刹车]",
      `分支 ${gitInfo.branch} (锚点 ${gitInfo.anchorOid.slice(0, 10)}) 对应改动已累计 ${history.consecutiveFailures} 次审查失败（含 BLOCK ${history.consecutiveBlocks} 次与超时/异常）。`,
      "禁止继续循环刷审、重试超时或切新分支重置计数！请立即停手向用户汇报当前状态，由用户直接拍板合入或回滚重做。",
    ].join("\n");
    fs.writeFileSync(resolvedOutPath, msg + "\n", "utf8");
    return { ok: false, status: 2, circuitBreakerTripped: true, consecutiveFailures: history.consecutiveFailures, consecutiveBlocks: history.consecutiveBlocks, mode, outPath: outNorm, errorSummary: "已触发 2 次未收敛硬刹车（含超时与切分支识别）：立即停手交由用户裁决。" };
  }

  const r1ReportFile = prevReviewPath && fs.existsSync(path.resolve(prevReviewPath)) ? path.resolve(prevReviewPath) : history.consecutiveBlocks >= 1 ? history.lastBlockOutPath : null;
  const isRound2Verify = Boolean(isGateMode && r1ReportFile);
  let effectiveTier = requestedTier;
  if (!options.forceTier) {
    if (requestedTier !== "high" && (isRound2Verify || (isGateMode && gitInfo?.isSmallChange))) effectiveTier = "high";
    else if (isGateMode && !isRound2Verify && gitInfo?.isLargeChange && requestedTier === "high") effectiveTier = "xhigh";
  }

  const { codexExe, codexVersion } = resolveModernCodexExe();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-codex-"));
  const privateOut = path.join(tempRoot, "out.md");
  const t0 = performance.now();

  try {
    const frozenImages = validateAndFreezeImages(rawImages, tempRoot);
    if (isGateMode && frozenImages.length >= 2 && new Set(frozenImages.map((i) => i.sha256)).size < 2) {
      throw new Error("检测到重复字节图像（SHA-256 相同），禁止用同一张截图冒充原型与实机对照。");
    }

    const catalogPath = prepareSingleAgentCatalog(tempRoot);
    const devInstr = buildDeveloperInstructions(mode, isRound2Verify, frozenImages.length, Boolean(gitInfo?.isLargeChange));
    const stdinText = isRound2Verify
      ? `# [第 1 轮阻断报告（仅核销以下阻断项，禁新开发散议题）]\n${fs.readFileSync(r1ReportFile, "utf8").slice(0, 12_000)}\n\n# [本次任务简报]\n${briefText}`
      : briefText;

    const gatewayUrl = getGatewayUrl();
    const overrides = [
      "--disable", "multi_agent", "-m", getModelName(),
      ...(gatewayUrl ? ["-c", `openai_base_url="${gatewayUrl}"`] : []),
      ...(catalogPath ? ["-c", `model_catalog_json="${catalogPath}"`] : []),
      ...(devInstr ? ["-c", `developer_instructions=${JSON.stringify(devInstr)}`] : []),
      "-c", `model_reasoning_effort="${effectiveTier}"`, "-c", 'approval_policy="never"',
      ...(process.platform === "win32" ? ["-c", 'windows.sandbox="elevated"'] : []),
      "-c", "model_context_window=480000", "-c", 'service_tier="priority"', "--json", "-o", privateOut,
    ];
    const args = mode === "review-uncommitted"
      ? ["-C", resolvedCwd, "exec", "review", "--ephemeral", "--ignore-user-config", "--uncommitted", ...overrides]
      : ["exec", "--ephemeral", "--ignore-user-config", ...(gitInfo ? [] : ["--skip-git-repo-check"]), "-C", resolvedCwd, "-s", "read-only", ...overrides, ...frozenImages.flatMap((i) => ["-i", i.fsPath]), "-"];

    const runOnce = () => spawnSync(codexExe, args, { input: mode === "review-uncommitted" ? undefined : stdinText, encoding: "utf8", timeout: TIER_TIMEOUT_MS[effectiveTier], maxBuffer: 64 * 1024 * 1024, windowsHide: true });

    let proc = runOnce(), retried = false;
    if ((proc.status ?? 1) !== 0 && !proc.error && TRANSIENT_NET_RE.test(`${proc.stderr || ""}\n${proc.stdout || ""}`)) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
      retried = true;
      proc = runOnce();
    }

    if (fs.existsSync(privateOut)) fs.copyFileSync(privateOut, resolvedOutPath);
    const elapsedSec = Number(((performance.now() - t0) / 1000).toFixed(2));
    const verdict = extractReviewVerdict(privateOut);
    const status = proc.status ?? (proc.error ? 1 : 0), ok = status === 0;

    let usage = null;
    for (const line of String(proc.stdout || "").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { const ev = JSON.parse(line); if (ev.type === "turn.completed" && ev.usage) usage = ev.usage; } catch {}
    }

    const coreResult = { ok, status, tier: effectiveTier, mode, round: isRound2Verify ? 2 : 1, imageCount: frozenImages.length, retried, elapsedSec, usage, verdict, outPath: outNorm };
    const ledgerDir = getLedgerDir();
    fs.mkdirSync(ledgerDir, { recursive: true });
    fs.appendFileSync(
      path.join(ledgerDir, "scoreboard.jsonl"),
      JSON.stringify({ ts: new Date().toISOString(), cwd: (gitInfo?.topLevel || resolvedCwd).replace(/\\/g, "/"), repoKey: gitInfo?.repoKey || null, branch: gitInfo?.branch || null, headOid: gitInfo?.headOid || null, anchorOid: gitInfo?.anchorOid || null, ...(currentSessionKey ? { sessionKey: currentSessionKey } : {}), changedFiles: isGateMode ? gitInfo?.changedFiles || [] : [], repo: path.basename(gitInfo?.topLevel || resolvedCwd), ...(options.taskTag ? { taskTag: options.taskTag } : {}), ...coreResult }) + "\n",
      "utf8"
    );

    return { ...coreResult, codexVersion, ...(!ok ? { errorSummary: (proc.stderr || "").trim() || proc.error?.message || `exit ${status}` } : {}) };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

function parseCliArgs(argv) {
  const opts = { tier: "high", forceTier: false, mode: "exec", cwd: process.cwd(), images: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`参数 ${arg} 缺少取值`); return argv[++i]; };
    if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--tier") opts.tier = next();
    else if (arg === "--force-tier") opts.forceTier = true;
    else if (arg === "--mode") opts.mode = next();
    else if (arg === "--cwd") opts.cwd = next();
    else if (arg === "--brief") opts.briefPath = next();
    else if (arg === "--prev-review") opts.prevReviewPath = next();
    else if (arg === "--out") opts.outPath = next();
    else if (arg === "--isolate") next();
    else if (arg === "--task-tag") opts.taskTag = next();
    else if (arg === "--image" || arg === "-i") opts.images.push(next());
    else throw new Error(`未知参数: ${arg}`);
  }
  return opts;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write("Usage: node codex-bridge.mjs --mode <review|exec> --tier <high|xhigh|max> --cwd <dir> --brief <file> [--image <img...>] [--prev-review <r1.md>] --out <file>\n");
      process.exit(0);
    }
    const res = runCodexBridge(opts);
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    process.exit(res.ok ? 0 : res.status || 1);
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, status: 1, errorSummary: err instanceof Error ? err.message : String(err) }, null, 2) + "\n");
    process.exit(1);
  }
}
