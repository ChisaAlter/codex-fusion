import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const GATE_MODES = new Set(["review", "custom-review", "visual-gate"]);
const MAX_LEDGER_FILES = 80;
const STRIKE_WINDOW_MS = 3 * 60 * 60 * 1000;
const SHARED_DEFAULT_BRANCHES = new Set(["main", "master"]);
const DEFAULT_LEDGER_DIR = path.join(os.homedir(), ".gemini", "config", "plugin-data", "codex-fusion");

function getLedgerDir() {
  const override = process.env.CODEX_FUSION_DATA_DIR;
  return override?.trim() ? path.resolve(override.trim()) : DEFAULT_LEDGER_DIR;
}

function gitRun(cwd, args) {
  return spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true, timeout: 5_000 });
}

function ledgerPath() {
  return path.join(getLedgerDir(), 'scoreboard.jsonl');
}

export function fingerprint(value) {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 24);
}

export function sessionFor(options, outPath, briefPath) {
  const explicit = options.session ?? process.env.CODEX_FUSION_SESSION;
  if (explicit !== undefined) {
    if (typeof explicit !== 'string' || !explicit.trim()) throw new Error('--session 不能为空');
    return explicit.trim();
  }
  const task = [path.resolve(briefPath || outPath), path.dirname(outPath)];
  return extractSessionKey(outPath) || 'task-' + fingerprint(JSON.stringify(task));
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
  const trackedNames = (gitRun(topLevel, ["diff", "--name-only", "-z", diffBase]).stdout || "").split("\0").filter(Boolean);
  const untrackedNames = (gitRun(topLevel, ["ls-files", "--others", "--exclude-standard", "-z"]).stdout || "").split("\0").filter(Boolean);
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

export function reviewContext(info, includeDiff) {
  if (!info.anchorOid) return '';
  const lines = [
    `Git 基线 ${info.anchorOid}，请从基线到当前工作区核对本次变更，含尚未跟踪的文件。`,
    '相关路径（最多 80 个）' + JSON.stringify(info.changedFiles),
  ];
  // Read-only agents may only have file tools, so supply a bounded patch for tracked changes.
  if (includeDiff) {
    const diff = gitRun(info.topLevel, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', info.anchorOid, '--']);
    if (diff.stdout) lines.push(diff.stdout.slice(0, 48_000));
    if (diff.status !== 0 || diff.stdout?.length > 48_000) lines.push('差异未完整展示，请结合文件内容核对。');
  }
  return lines.join('\n');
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
  const file = ledgerPath();
  if (!gitInfo || !fs.existsSync(file)) return { consecutiveFailures: 0, consecutiveBlocks: 0, lastBlockOutPath: null };

  const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean);
  let consecutiveFailures = 0, consecutiveBlocks = 0, lastBlockOutPath = null;
  let completedSecondRound = false;
  let lastBlockHash;
  const now = Date.now();
  const isDefaultBranch = SHARED_DEFAULT_BRANCHES.has(String(gitInfo.branch || "").toLowerCase());

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let row;
    try { row = JSON.parse(lines[i]); } catch { continue; }
    if (!row || (row.repoKey || String(row.cwd || "").toLowerCase()) !== gitInfo.repoKey) continue;
    if (!GATE_MODES.has(row.mode)) continue;
    const age = now - Date.parse(row.ts);
    if (!Number.isFinite(age) || age > STRIKE_WINDOW_MS) continue;

    const rowSessionKey = row.sessionKey || extractSessionKey(row.outPath);
    if (isDefaultBranch && currentSessionKey && rowSessionKey && rowSessionKey !== currentSessionKey) continue;
    // Old records without a session id can only be attributed by file overlap.
    if (isDefaultBranch && (!rowSessionKey || !currentSessionKey) && !hasFileOverlap(row.changedFiles, gitInfo.changedFiles)) continue;

    const sameBranch = row.branch === gitInfo.branch;
    const sameAnchor = row.anchorOid ? row.anchorOid === gitInfo.anchorOid : row.headOid === gitInfo.headOid;
    // On a local default branch the merge base moves with every commit.
    const sameTask = isDefaultBranch && sameBranch && currentSessionKey && rowSessionKey === currentSessionKey;
    if (!sameAnchor && !sameTask) continue;
    const sameWork = sameBranch || hasFileOverlap(row.changedFiles, gitInfo.changedFiles);
    if (!sameWork) continue;
    if (sameBranch && row.headOid && !isCommitAncestor(gitInfo.topLevel, row.headOid, gitInfo.headOid)) break;

    if (row.ok && row.verdict?.verdict === "PASS") break;
    if (row.round === 2) completedSecondRound = true;
    consecutiveFailures += 1;
    if (row.verdict?.verdict === 'BLOCK' && (row.processStatus ?? row.status) === 0) {
      consecutiveBlocks += 1;
      if (!lastBlockOutPath && row.outPath && fs.existsSync(row.outPath)) {
        lastBlockOutPath = row.outPath;
        lastBlockHash = row.reportHash;
      }
    }
  }
  // An explicit --prev-review may supply R1 from a different checkout or a historical ledger.
  if (completedSecondRound) consecutiveFailures = Math.max(consecutiveFailures, 2);
  return { consecutiveFailures, consecutiveBlocks, lastBlockOutPath, lastBlockHash };
}

export function workspaceInfo(cwd) {
  return resolveGitBriefInfo(cwd) || {
    topLevel: cwd, repoKey: cwd.toLowerCase(), branch: 'main',
    headOid: null, anchorOid: null, changedFiles: [],
  };
}

export function recordRun(info, sessionKey, taskTag, result) {
  const { topLevel, repoKey, branch, headOid, anchorOid, changedFiles } = info;
  const row = {
    ts: new Date().toISOString(), cwd: topLevel, repo: path.basename(topLevel), repoKey,
    branch, headOid, anchorOid, sessionKey, taskTag, changedFiles: GATE_MODES.has(result.mode) ? changedFiles : [],
    ...result,
  };
  fs.mkdirSync(getLedgerDir(), { recursive: true });
  fs.appendFileSync(ledgerPath(), JSON.stringify(row) + '\n');
}

// Reserve a review chain before reading its ledger. Parallel sessions on main stay independent.
export function withReviewLock(info, sessionKey, run) {
  const scope = SHARED_DEFAULT_BRANCHES.has(info.branch) ? sessionKey : info.anchorOid;
  const key = fingerprint(JSON.stringify([info.repoKey, scope]));
  const dir = getLedgerDir();
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, `active-${key}`);
  const ticket = fs.mkdtempSync(path.join(dir, 'starting-'));
  const owner = `${process.pid}-${crypto.randomUUID()}`;
  try {
    // Publish a nonempty directory atomically. Only the exact stale owner's file can be removed.
    fs.writeFileSync(path.join(ticket, owner), '');
    if (fs.existsSync(lock)) {
      const [prior] = fs.readdirSync(lock);
      if (prior) {
        const pid = Number(prior.split('-')[0]);
        try { process.kill(pid, 0); } catch (error) {
          if (error.code !== 'ESRCH') throw error;
          fs.unlinkSync(path.join(lock, prior));
        }
        if (fs.existsSync(path.join(lock, prior))) throw new Error('该改动链已有审查在运行，请等待当前调用完成');
      }
      fs.rmdirSync(lock);
    }
    fs.renameSync(ticket, lock);
    try { return run(); } finally { fs.renameSync(lock, ticket); }
  } finally {
    fs.rmSync(ticket, { recursive: true, force: true });
  }
}
