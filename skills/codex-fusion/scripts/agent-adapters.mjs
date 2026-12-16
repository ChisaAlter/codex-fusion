import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TIMEOUT_MS } from './fusion-config.mjs';

const TRANSIENT_NET_RE =
  /(?:502 Bad Gateway|503 Service Unavailable|504 Gateway|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up|connection closed|stream disconnected)/i;

const DEFAULT_GATEWAY_URL = "http://127.0.0.1:3425/backend-api/codex";
const DEFAULT_CATALOG_FS_PATH = path.join(os.homedir(), ".codex", "magpie-desktop-models.json");

function launch(exe, args, options) {
  // A JS entry point works on Windows too, without a shell or a .cmd wrapper.
  if (/\.[cm]?js$/i.test(exe)) return spawnSync(process.execPath, [exe, ...args], options);
  return spawnSync(exe, args, options);
}

function findExecutable(name) {
  let file = name;
  if (!/[\\/]/.test(name)) {
    const probe = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', [name], {
      encoding: 'utf8', windowsHide: true, timeout: 5_000,
    });
    const paths = (probe.stdout || '').trim().split(/\r?\n/);
    file = paths.find(p => p && !/\.(cmd|bat)$/i.test(p)) || paths[0];
  }
  if (!file || !fs.statSync(file, { throwIfNoEntry: false })?.isFile() || /\.(cmd|bat)$/i.test(file)) {
    throw new Error(`找不到可运行的 ${name}，请将 executable 指向 CLI 二进制或 JS 入口`);
  }
  fs.accessSync(file, /\.[cm]?js$/i.test(file) ? fs.constants.R_OK : fs.constants.X_OK);
  return path.resolve(file);
}

export function resolveModernCodexExe(executable) {
  let candidate = executable || process.env.CODEX_FUSION_CODEX_EXE?.trim() || '';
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
  candidate = findExecutable(candidate || 'codex');
  const verProc = launch(candidate, ["--version"], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
  if (verProc.error) throw verProc.error;
  const verRaw = `${verProc.stdout || ""} ${verProc.stderr || ""}`.trim();
  const m = verRaw.match(/(\d+)\.(\d+)\.(\d+)/);
  if (verProc.status !== 0 || !m || Number(m[1]) * 1e6 + Number(m[2]) * 1e3 + Number(m[3]) < 166_000) {
    throw new Error(`codex.exe 版本过低或无法解析（${verRaw}），要求 >= 0.166.0。`);
  }
  return { codexExe: candidate, codexVersion: verRaw.replace(/^codex-cli\s+/i, '').trim() };
}

export function prepareAgent(spec) {
  if (spec.runtime === 'codex') {
    const { codexExe, codexVersion } = resolveModernCodexExe(spec.executable);
    return { ...spec, executable: codexExe, codexVersion };
  }
  const name = spec.runtime === 'claude-code' ? 'claude' : spec.runtime;
  return { ...spec, executable: findExecutable(spec.executable || name) };
}

function prepareSingleAgentCatalog(tempRoot, catalogFsPath) {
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

function* jsonLines(stdout) {
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { yield JSON.parse(line); } catch { /* CLI startup notices are not output events. */ }
  }
}

function codex(agent, request) {
  const { cwd, readOnly, instructions, prompt, images, tempRoot, tier, isGit, mode } = request;
  const out = path.join(tempRoot, 'last-message.md');
  const gateway = (process.env.CODEX_FUSION_GATEWAY_URL ?? (agent.legacy ? DEFAULT_GATEWAY_URL : '')).trim();
  const catalog = process.env.CODEX_FUSION_CATALOG_PATH?.trim() || (agent.legacy && DEFAULT_CATALOG_FS_PATH);
  const catalogPath = catalog && prepareSingleAgentCatalog(tempRoot, path.resolve(catalog));
  const nativeReview = mode === 'review-uncommitted';
  const args = [
    '-C', cwd, 'exec', ...(nativeReview ? ['review', '--uncommitted'] : []), '--ephemeral',
    ...(agent.legacy ? ['--ignore-user-config', '-c', 'model_context_window=480000', '-c', 'service_tier="priority"'] : []),
    '--disable', 'multi_agent', '-c', 'approval_policy="never"',
    '-c', `model_reasoning_effort="${tier}"`, '--json', '-o', out,
  ];
  if (agent.model) args.push('-m', agent.model);
  if (gateway && !/^(off|none|false)$/i.test(gateway)) args.push('-c', 'openai_base_url=' + JSON.stringify(gateway));
  if (catalogPath) args.push('-c', 'model_catalog_json=' + JSON.stringify(catalogPath));
  if (agent.legacy && process.platform === 'win32') args.push('-c', 'windows.sandbox="elevated"');
  if (!nativeReview) {
    if (!isGit) args.push('--skip-git-repo-check');
    if (instructions) args.push('-c', 'developer_instructions=' + JSON.stringify(instructions));
    args.push('-s', readOnly ? 'read-only' : 'workspace-write');
    for (const image of images) args.push('-i', image.fsPath);
    args.push('-');
  }
  return {
    exe: agent.executable, args, input: nativeReview ? undefined : prompt, codexVersion: agent.codexVersion,
    parse(stdout) {
      let usage = null;
      for (const event of jsonLines(stdout)) {
        if (event.type === 'turn.completed') usage = event.usage;
      }
      return { text: fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '', usage };
    },
  };
}

function claude(agent, { instructions, prompt, readOnly, images, tier }) {
  const args = ['-p', '--no-session-persistence', '--verbose', '--output-format', 'stream-json', '--input-format', 'stream-json'];
  if (agent.model) args.push('--model', agent.model);
  if (agent.effort) args.push('--effort', tier);
  if (instructions) args.push('--append-system-prompt', instructions);
  if (readOnly) {
    args.push('--permission-mode', 'plan', '--tools', 'Read,Glob,Grep', '--strict-mcp-config');
  } else {
    args.push('--permission-mode', 'acceptEdits');
  }
  const content = [{ type: 'text', text: prompt }];
  for (const { fsPath, mime } of images) {
    content.push({ type: 'image', source: { type: 'base64', media_type: mime, data: fs.readFileSync(fsPath, 'base64') } });
  }
  const input = JSON.stringify({ type: 'user', session_id: '', message: { role: 'user', content }, parent_tool_use_id: null }) + '\n';
  return {
    exe: agent.executable, args, input,
    parse(stdout) {
      let result;
      for (const event of jsonLines(stdout)) {
        if (event.type === 'result') result = event;
      }
      if (!result) throw new Error('Claude Code 未返回 result 事件');
      if (result.is_error || (result.subtype && result.subtype !== 'success')) {
        throw new Error(result.result || result.errors?.join('\n') || result.subtype || 'Claude Code 运行失败');
      }
      return { text: result.result, usage: result.usage };
    },
  };
}

function gemini(agent, request) {
  const { instructions, prompt, readOnly, images } = request;
  const args = ['--approval-mode', readOnly ? 'plan' : 'auto_edit'];
  if (agent.model) args.push('--model', agent.model);
  // Gemini CLI 0.74 can silently skip @path attachments from a separate temporary directory.
  if (images.length) {
    return acp({ executable: agent.executable, args: ['--acp', ...args] }, request);
  }
  args.push('--output-format', 'json');
  const input = [instructions, prompt].filter(Boolean).join('\n\n').replace(/(?<!\\)@/g, '\\@');
  return {
    exe: agent.executable, args, input,
    parse(stdout) {
      const result = JSON.parse(stdout);
      if (result.error) throw new Error(result.error.message || 'Gemini CLI 运行失败');
      return { text: result.response, usage: result.stats };
    },
  };
}

function openCode(agent, { instructions, prompt, readOnly, images }) {
  const args = ['run', '--format', 'json', '--agent', readOnly ? 'plan' : 'build'];
  if (agent.model) args.push('--model', agent.model);
  for (const { fsPath } of images) args.push('--file', fsPath);
  return {
    exe: agent.executable, args, input: [instructions, prompt].filter(Boolean).join('\n\n'),
    parse(stdout) {
      let text = '';
      const steps = [];
      for (const event of jsonLines(stdout)) {
        if (event.type === 'error') throw new Error(event.error?.message || event.error?.data?.message || 'OpenCode 运行失败');
        if (event.type === 'text' && typeof event.part?.text === 'string') text += event.part.text;
        if (event.type === 'step_finish' && event.part?.tokens) steps.push(event.part.tokens);
      }
      return { text, usage: steps.length ? { steps } : null };
    },
  };
}

function command(agent, { role, mode, tier, instructions, prompt, readOnly, images }) {
  const payload = {
    version: 1, role, mode, model: agent.model ?? null, tier, readOnly, instructions, prompt,
    images: images.map(({ fsPath, mime }) => ({ path: fsPath, mime })),
  };
  return {
    exe: agent.executable, args: agent.args || [], input: JSON.stringify(payload) + '\n',
    parse(stdout) {
      const result = JSON.parse(stdout);
      if (result.error || result.ok === false) throw new Error(result.error?.message || result.error || '自定义 Agent 运行失败');
      return { text: result.text, usage: result.usage };
    },
  };
}

function acp(agent, request) {
  const client = fileURLToPath(new URL('./acp-client.mjs', import.meta.url));
  return command({ executable: process.execPath, args: [client, JSON.stringify(agent)] }, request);
}

const adapters = { codex, 'claude-code': claude, gemini, opencode: openCode, acp, command };

export function runAgent(agent, request) {
  const job = adapters[agent.runtime](agent, request);
  const runOnce = () => launch(job.exe, job.args, {
    input: job.input, cwd: request.cwd, encoding: 'utf8', windowsHide: true,
    timeout: TIMEOUT_MS[request.tier], killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024,
  });
  let proc = runOnce();
  let retried = false;
  // Replaying a writer can duplicate partially applied edits.
  if (request.readOnly && proc.status !== 0 && !proc.error && TRANSIENT_NET_RE.test(proc.stderr + '\n' + proc.stdout)) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    fs.rmSync(path.join(request.tempRoot, 'last-message.md'), { force: true });
    retried = true;
    proc = runOnce();
  }
  const metadata = { retried, processStatus: proc.status, codexVersion: job.codexVersion };
  if (proc.error || proc.status !== 0) {
    const detail = proc.error?.message || proc.stderr?.trim() || proc.stdout?.trim() || `exit ${proc.status ?? proc.signal}`;
    return { ...metadata, errorSummary: detail.slice(-2000) };
  }
  try {
    const { text, usage } = job.parse(proc.stdout);
    if (typeof text !== 'string' || !text.trim()) throw new Error('Agent 未返回有效报告');
    return { ...metadata, text, usage };
  } catch (error) {
    return { ...metadata, errorSummary: agent.runtime + ' 输出无效，' + error.message };
  }
}
