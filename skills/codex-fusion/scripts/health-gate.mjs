#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = path.resolve(SCRIPT_DIR, "..", "..", "..");

// 全插件唯一真源：动态由 Unicode 码点还原禁用妥协词，避免源码字面量自检冲突
const BANNED_CODEPOINTS = [
  [27490, 34880, 26041, 26696],
  [20020, 26102, 32531, 35299],
  [20808, 25163, 21160, 32469, 36807],
  [24212, 24613, 20828, 24213],
  [20020, 26102, 32469, 36807],
];
export const BANNED_TERMS = BANNED_CODEPOINTS.map((codes) => String.fromCodePoint(...codes));

const GLOBAL_BUDGET_MAX_BYTES = 17_000;
const GLOBAL_BUDGET_MAX_TOKENS = 6_500;

export const MANAGED_FILE_SPECS = [
  { relPath: "rules/AGENTS.md", maxBytes: 600, maxLines: 15, forbidFrontmatter: true },
  { relPath: "skills/codex-fusion/SKILL.md", maxBytes: 4500, maxLines: 110, checkCso: true },
  { relPath: "skills/codex-retro/SKILL.md", maxBytes: 4000, maxLines: 100, checkCso: true },
  { relPath: "skills/codex-fusion/references/review-rubric.md", maxBytes: 8000, maxLines: 180 },
  { relPath: "skills/codex-fusion/references/design-red-flags.md", maxBytes: 6000, maxLines: 150 },
];

export function countLines(text) {
  if (!text) return 0;
  const norm = text.replace(/\r\n/g, "\n");
  const body = norm.endsWith("\n") ? norm.slice(0, -1) : norm;
  return body.length === 0 ? 0 : body.split("\n").length;
}

export function maskTerm(term) {
  return term.length <= 2 ? term[0] + "*" : term[0] + "*".repeat(term.length - 2) + term[term.length - 1];
}

export function resolveCapacityRule(relLower) {
  const exact = MANAGED_FILE_SPECS.find((s) => s.relPath.toLowerCase() === relLower);
  if (exact) return { maxBytes: exact.maxBytes, maxLines: exact.maxLines, forbidFrontmatter: Boolean(exact.forbidFrontmatter) };
  return /^(?:skills\/[^/]+\/)?references\/[^/]+\.md$/.test(relLower)
    ? { maxBytes: 8000, maxLines: 180, forbidFrontmatter: false }
    : null;
}

function estimateTokens(text) {
  let ascii = 0, nonAscii = 0;
  for (const ch of text) ch.codePointAt(0) <= 0x7f ? (ascii += 1) : (nonAscii += 1);
  return Math.ceil(ascii / 4 + nonAscii * 1.03);
}

function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return null;
  const result = {};
  let currentKey = null, blockLines = [];
  const flush = () => {
    if (currentKey) {
      result[currentKey] = blockLines.join(" ").replace(/\s+/g, " ").trim();
      currentKey = null;
      blockLines = [];
    }
  };
  for (const line of match[1].split(/\r?\n/)) {
    if (currentKey && (/^\s+\S/.test(line) || line.trim() === "")) {
      blockLines.push(line.trim());
      continue;
    }
    flush();
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const rest = kv[2].trim();
    if ([">", ">-", "|", "|-"].includes(rest)) currentKey = kv[1];
    else result[kv[1]] = rest.replace(/^["']|["']$/g, "").trim();
  }
  flush();
  return result;
}

function checkMarkdownDeadLinks(absMdPath, relMdPath) {
  const dead = [];
  const stripped = fs.readFileSync(absMdPath, "utf8").replace(/```[\s\S]*?```/g, "");
  const linkRe = /\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m;
  while ((m = linkRe.exec(stripped)) !== null) {
    const rawTarget = m[1].trim();
    if (!rawTarget || rawTarget.startsWith("#") || /^(?:https?|mailto|customization|conversation):/i.test(rawTarget) || /[<>]/.test(rawTarget)) continue;
    const clean = rawTarget.split("#")[0].split("?")[0];
    if (!clean) continue;
    let resolvedPath;
    if (/^file:\/\//i.test(clean)) {
      try { resolvedPath = fileURLToPath(clean); } catch { resolvedPath = clean.replace(/^file:\/\/\/?/i, ""); }
    } else {
      resolvedPath = path.resolve(path.dirname(absMdPath), clean);
    }
    if (!fs.existsSync(resolvedPath)) {
      dead.push({ sourceFile: relMdPath, linkTarget: rawTarget, resolvedPath: resolvedPath.replace(/\\/g, "/") });
    }
  }
  return dead;
}

const IGNORED_SCAN_DIRS = new Set([".git", "node_modules", "docs", "plugin-data"]);

function walkFiles(dirPath, list = [], isRoot = true) {
  if (!fs.existsSync(dirPath)) return list;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.isDirectory() && (entry.name === ".git" || entry.name === "node_modules" || (isRoot && IGNORED_SCAN_DIRS.has(entry.name)))) continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) walkFiles(full, list, false);
    else if (entry.isFile()) list.push(full);
  }
  return list;
}

export function runHealthGate({ pluginRoot = DEFAULT_PLUGIN_ROOT } = {}) {
  const resolvedRoot = path.resolve(pluginRoot);
  const home = os.homedir();
  const warnings = [], errors = [];

  const globalCandidates = [path.join(home, ".gemini", "GEMINI.md"), path.join(home, ".gemini", "config", "GEMINI.md")];
  const pluginRulesDir = path.join(resolvedRoot, "rules");
  if (fs.existsSync(pluginRulesDir)) {
    for (const n of fs.readdirSync(pluginRulesDir)) if (n.toLowerCase().endsWith(".md")) globalCandidates.push(path.join(pluginRulesDir, n));
  }

  let globalTotalBytes = 0, globalTotalTokens = 0;
  const globalFiles = [];
  for (const filePath of globalCandidates) {
    if (!fs.existsSync(filePath)) continue;
    const text = fs.readFileSync(filePath, "utf8");
    const bytes = Buffer.byteLength(text, "utf8");
    const estimatedTokens = estimateTokens(text);
    globalTotalBytes += bytes;
    globalTotalTokens += estimatedTokens;
    globalFiles.push({ path: filePath.replace(/\\/g, "/"), bytes, lines: countLines(text), estimatedTokens });
  }
  if (globalTotalBytes > GLOBAL_BUDGET_MAX_BYTES) errors.push(`全局常驻规则总字节数超限：${globalTotalBytes}B > ${GLOBAL_BUDGET_MAX_BYTES}B`);
  if (globalTotalTokens >= GLOBAL_BUDGET_MAX_TOKENS) errors.push(`全局常驻规则估算 Token 超限：${globalTotalTokens} >= ${GLOBAL_BUDGET_MAX_TOKENS}`);

  const managedMap = new Map(MANAGED_FILE_SPECS.map((item) => [item.relPath, item]));
  const skillsDir = path.join(resolvedRoot, "skills");
  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const refsDir = path.join(skillsDir, entry.name, "references");
      if (!fs.existsSync(refsDir)) continue;
      for (const f of fs.readdirSync(refsDir)) {
        if (!f.toLowerCase().endsWith(".md")) continue;
        const rel = `skills/${entry.name}/references/${f}`;
        if (!managedMap.has(rel)) managedMap.set(rel, { relPath: rel, maxBytes: 8000, maxLines: 180 });
      }
    }
  }

  const pluginFiles = [], csoChecks = [], deadLinks = [];
  for (const spec of managedMap.values()) {
    const abs = path.join(resolvedRoot, spec.relPath);
    if (!fs.existsSync(abs)) {
      pluginFiles.push({ relPath: spec.relPath, exists: false, status: "missing" });
      errors.push(`缺失受管文件：${spec.relPath}`);
      continue;
    }
    const content = fs.readFileSync(abs, "utf8");
    const bytes = Buffer.byteLength(content, "utf8");
    const lines = countLines(content);
    const bytePct = Number(((bytes / spec.maxBytes) * 100).toFixed(1));
    const linePct = Number(((lines / spec.maxLines) * 100).toFixed(1));

    let status = "ok";
    if (bytes > spec.maxBytes || lines > spec.maxLines) {
      status = "exceeded";
      errors.push(`${spec.relPath} 超出硬上限：${bytes}B/${spec.maxBytes}B, ${lines}行/${spec.maxLines}行`);
    } else if (bytes >= Math.ceil(spec.maxBytes * 0.85) || lines >= Math.ceil(spec.maxLines * 0.85)) {
      status = "warning_85pct";
      warnings.push(`${spec.relPath} 达到 85% 容量预警线：${bytes}B/${spec.maxBytes}B, ${lines}行/${spec.maxLines}行`);
    }
    if (spec.forbidFrontmatter && /^---\r?\n/.test(content)) {
      status = "invalid_frontmatter";
      errors.push(`${spec.relPath} 禁止包含 YAML frontmatter`);
    }
    pluginFiles.push({ relPath: spec.relPath, exists: true, bytes, maxBytes: spec.maxBytes, bytePct, lines, maxLines: spec.maxLines, linePct, status });

    if (spec.checkCso) {
      const fm = parseFrontmatter(content);
      const desc = fm?.description || "";
      const leaks = !desc || /\bP0\b[\s\S]*\bP1\b|\bStep\s*1\b[\s\S]*\bStep\s*2\b|阶段一[\s\S]*阶段二|第一步[\s\S]*第二步/i.test(desc);
      const csoOk = Boolean(fm?.name && desc && !leaks);
      csoChecks.push({ relPath: spec.relPath, skillName: fm?.name || null, descriptionBytes: Buffer.byteLength(desc, "utf8"), csoCompliant: csoOk });
      if (!csoOk) errors.push(`${spec.relPath} 未通过 CSO 检查`);
    }
    deadLinks.push(...checkMarkdownDeadLinks(abs, spec.relPath));
  }

  const readmePath = path.join(resolvedRoot, "README.md");
  if (fs.existsSync(readmePath)) deadLinks.push(...checkMarkdownDeadLinks(readmePath, "README.md"));
  for (const dl of deadLinks) errors.push(`死链：${dl.sourceFile} -> ${dl.linkTarget}`);

  const allPluginFiles = walkFiles(resolvedRoot);
  const bannedHits = [];
  for (const absFile of allPluginFiles) {
    if (![".md", ".json", ".mjs", ".js", ".svg", ".txt", ".toml", ".yaml", ".yml"].includes(path.extname(absFile).toLowerCase())) continue;
    const text = fs.readFileSync(absFile, "utf8");
    const rel = path.relative(resolvedRoot, absFile).replace(/\\/g, "/");
    for (const term of BANNED_TERMS) if (text.includes(term)) bannedHits.push({ file: rel, maskedTerm: maskTerm(term) });
  }
  if (bannedHits.length > 0) errors.push(`插件目录检出 ${bannedHits.length} 处禁用妥协词汇命中`);

  return {
    ok: errors.length === 0,
    checkedAt: new Date().toISOString(),
    pluginRoot: resolvedRoot.replace(/\\/g, "/"),
    globalRulesBudget: {
      maxBytes: GLOBAL_BUDGET_MAX_BYTES,
      maxTokens: GLOBAL_BUDGET_MAX_TOKENS,
      totalBytes: globalTotalBytes,
      byteUsagePct: Number(((globalTotalBytes / GLOBAL_BUDGET_MAX_BYTES) * 100).toFixed(1)),
      estimatedTokens: globalTotalTokens,
      tokenUsagePct: Number(((globalTotalTokens / GLOBAL_BUDGET_MAX_TOKENS) * 100).toFixed(1)),
      files: globalFiles,
    },
    pluginFiles,
    csoChecks,
    deadLinkCount: deadLinks.length,
    deadLinks,
    bannedTermsScan: { scannedFiles: allPluginFiles.length, hitCount: bannedHits.length, hits: bannedHits },
    warnings,
    errors,
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const idx = process.argv.indexOf("--plugin-root");
  const report = runHealthGate({ pluginRoot: idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : DEFAULT_PLUGIN_ROOT });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  process.exit(report.ok ? 0 : 1);
}
