#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareAgent, runAgent } from './agent-adapters.mjs';
import { loadConfig, TIMEOUT_MS } from './fusion-config.mjs';
import {
  fingerprint, GATE_MODES, inspectRecentReviewHistory, recordRun, reviewContext, sessionFor, withReviewLock, workspaceInfo,
} from './review-history.mjs';
import { buildDeveloperInstructions, parseVerdict, validateAndFreezeImages } from './review-protocol.mjs';

const DESIGN = '仅只读分析，独立给出设计方案、关键不变量、权衡和验证方法。不要修改文件、调用其他 Agent 或启动下一轮工作流。';
const IMPLEMENT = '按任务简报实现改动并做定向验证。若有独立方案，选一个作为基底，说明取舍。汇报改动和验证结果。不要提交、推送或另行调用评审，工作流会负责后续步骤。';
const REPAIR = '仅修复首轮报告中的阻断项，定向验证并汇报结果。不要提交、推送或另行调用评审。';

function buildPlan(options, config) {
  const { mode, risk, images } = options;
  const { agents, workflow } = config;
  if (options.tier && !Object.hasOwn(TIMEOUT_MS, options.tier)) throw new Error('非法 --tier ' + options.tier);
  if (risk && mode !== 'run') throw new Error('--risk 仅用于 --mode run');
  if (options.prevReviewPath && !GATE_MODES.has(mode)) throw new Error('--prev-review 仅用于审查');
  if (mode === 'run') {
    if (agents.primary.runtime === 'host') throw new Error('run 需要配置可执行的 agents.primary。宿主自行编码时请用 review');
    if (images.length) throw new Error('请在实现后采集最新截图并通过 --mode review 提交');
    if (!['normal', 'high', 'design'].includes(risk ?? 'normal')) throw new Error('非法 --risk ' + risk);
    const steps = [];
    if (risk === 'design' && workflow.blind_design) {
      steps.push({ role: 'primary', mode: 'design' }, { role: 'design', mode: 'design' });
    }
    steps.push({ role: 'primary', mode: 'implement' });
    if (risk === 'design' || risk === 'high' || workflow.default_review) {
      steps.push({ role: 'reviewer', mode: 'review' });
      if (workflow.max_review_rounds === 2) {
        steps.push({ role: 'primary', mode: 'repair', onBlock: true }, { role: 'reviewer', mode: 'review', onBlock: true });
      }
    }
    return steps;
  }
  if (mode === 'exec') return [{ role: 'design', mode }];
  if (mode === 'review-uncommitted') {
    if (agents.reviewer.runtime !== 'codex' || images.length) throw new Error('review-uncommitted 仅支持 Codex 纯代码审查');
    return [{ role: 'reviewer', mode }];
  }
  if (!GATE_MODES.has(mode)) throw new Error('非法 --mode ' + mode);
  if ((mode === 'visual-gate' && !images.length) || images.length === 1 || images.length > 6) {
    throw new Error('视觉审查需要 2~6 张 --image，纯代码审查请使用 review 且不传图');
  }
  return [{ role: images.length ? 'visual' : 'reviewer', mode }];
}

function describeStep(step, options, agents, info, previous) {
  const { role, mode } = step;
  const agent = agents[role];
  const readOnly = mode !== 'implement' && mode !== 'repair';
  const round = GATE_MODES.has(mode) && (previous || step.onBlock) ? 2 : 1;
  let tier = options.tier || agent.effort || (mode === 'design' ? 'xhigh' : 'high');
  if (GATE_MODES.has(mode) && !options.forceTier) {
    if (round === 2 || info.isSmallChange) tier = 'high';
    else if (info.isLargeChange && tier === 'high') tier = 'xhigh';
  }
  return { ...step, runtime: agent.runtime, model: agent.model || null, readOnly, round, tier };
}

function taskInput(step, brief, state, info, imageCount) {
  if (step.mode === 'design' || step.mode === 'exec') return { instructions: DESIGN, prompt: brief };
  if (step.mode === 'implement') {
    const proposals = state.plans.map((plan, i) => `## 独立方案 ${i + 1}\n${plan}`);
    return { instructions: IMPLEMENT, prompt: [brief, ...proposals].join('\n\n') };
  }
  const sections = [];
  if (state.previous) sections.push('# [第 1 轮阻断报告]\n' + state.previous);
  sections.push('# [本次任务简报]\n' + brief);
  if (step.mode === 'repair') return { instructions: REPAIR, prompt: sections.join('\n\n') };
  if (state.implementation) sections.push('# [主控的改动和验证记录，请独立核对]\n' + state.implementation);
  if (GATE_MODES.has(step.mode)) sections.push(reviewContext(info, step.runtime !== 'codex'));
  const instructions = buildDeveloperInstructions(step.mode, step.round === 2, imageCount, info.isLargeChange);
  return { instructions, prompt: sections.join('\n\n') };
}

function callStep(agent, step, request) {
  const start = performance.now();
  const result = runAgent(agent, { ...request, ...step });
  const report = result.text || '';
  const gate = GATE_MODES.has(step.mode);
  const verdict = gate && report ? parseVerdict(report) : null;
  let errorSummary = result.errorSummary;
  if (gate && !verdict && !errorSummary) errorSummary = '末行缺失或无效的 gpt-review-verdict 裁决';
  let status = 0;
  if (errorSummary) status = 1;
  else if (verdict?.verdict === 'BLOCK') status = 3;
  const summary = {
    ...step, ok: status === 0, status, processStatus: result.processStatus,
    elapsedSec: Number(((performance.now() - start) / 1000).toFixed(2)),
    imageCount: request.images.length, retried: result.retried, usage: result.usage ?? null,
    verdict, codexVersion: result.codexVersion,
  };
  return { summary, report, errorSummary };
}

function writeReport(file, report) {
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, report, { flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function readBlock(file, expectedHash) {
  if (!file || !fs.existsSync(file)) throw new Error('缺少第一轮报告，请用 --prev-review 指定原 BLOCK 报告');
  const report = fs.readFileSync(file, 'utf8');
  if (expectedHash && fingerprint(report) !== expectedHash) throw new Error('第一轮报告已被覆盖，请用 --prev-review 指定原报告');
  if (parseVerdict(report)?.verdict !== 'BLOCK') throw new Error('第一轮报告须包含有效 BLOCK 裁决');
  return report;
}

function executePlan(context, info, history) {
  const { options, config, brief, outPath, sessionKey, cwd, images, tempRoot } = context;
  const { agents, workflow } = config;
  const attempts = history?.consecutiveFailures || 0;
  if (attempts >= workflow.max_review_rounds || (options.prevReviewPath && workflow.max_review_rounds === 1)) {
    const errorSummary = `已达 ${workflow.max_review_rounds} 轮审查上限，请由用户决定后续处理。`;
    if (!fs.existsSync(outPath)) writeReport(outPath, errorSummary + '\n');
    return { ok: false, status: 2, circuitBreakerTripped: true, ...history, mode: options.mode, outPath, errorSummary };
  }
  const state = { plans: [], implementation: '', previous: '' };
  if (options.prevReviewPath) state.previous = readBlock(options.prevReviewPath);
  else if (history?.consecutiveBlocks) state.previous = readBlock(history.lastBlockOutPath, history.lastBlockHash);
  let plan = context.plan;
  if (options.mode === 'run' && attempts) {
    // A failed reviewer may be retried, but the primary already applied the implementation.
    plan = state.previous ? plan.filter(step => step.onBlock) : plan.filter(step => step.mode === 'review' && !step.onBlock);
  }
  // Check the whole selected route before allowing the primary to edit a file.
  const ready = {};
  for (const { role } of plan) ready[role] ??= prepareAgent(agents[role]);
  const steps = [];
  let reviews = attempts;
  for (const stage of plan) {
    const step = describeStep(stage, options, ready, info, state.previous);
    const input = taskInput(step, brief, state, info, images.length);
    const stepDir = fs.mkdtempSync(path.join(tempRoot, 'call-'));
    const { summary, report, errorSummary } = callStep(ready[step.role], step, {
      ...input, cwd, images, isGit: Boolean(info.headOid), tempRoot: stepDir,
    });
    if (!step.readOnly) info = workspaceInfo(cwd);
    const isReview = GATE_MODES.has(step.mode);
    if (isReview) reviews++;
    const repair = options.mode === 'run' && summary.status === 3 && reviews < workflow.max_review_rounds && step.round === 1;
    steps.push(summary);
    if (repair) {
      summary.outPath = outPath.replaceAll('\\', '/') + '.r1.md';
      summary.reportHash = fingerprint(report);
      writeReport(summary.outPath, report);
      recordRun(info, sessionKey, options.taskTag, summary);
      state.previous = report;
      continue;
    }
    if (summary.ok && !isReview && steps.length < plan.length) {
      recordRun(info, sessionKey, options.taskTag, summary);
      if (step.mode === 'design') state.plans.push(report);
      else state.implementation = [state.implementation, report].filter(Boolean).join('\n\n');
      continue;
    }
    let finalReport = report;
    if (state.implementation && isReview) finalReport = '# 主控交付记录\n\n' + state.implementation + '\n\n# 终审\n\n' + report;
    if (errorSummary) finalReport += '\n\n运行失败，' + errorSummary + '\n';
    summary.outPath = outPath.replaceAll('\\', '/');
    if (summary.status === 3) summary.reportHash = fingerprint(finalReport);
    writeReport(outPath, finalReport);
    recordRun(info, sessionKey, options.taskTag, summary);
    const result = { ...summary };
    if (errorSummary) result.errorSummary = errorSummary;
    if (options.mode === 'run') Object.assign(result, { mode: 'run', steps });
    return result;
  }
  throw new Error('没有可执行的工作流步骤');
}

export function runFusion(input = {}, legacy = false) {
  const options = { mode: 'exec', images: [], ...input };
  options.prevReviewPath ??= options.prevReview;
  const config = loadConfig(options.config, legacy);
  const plan = buildPlan(options, config);
  const cwd = path.resolve(options.cwd || process.cwd());
  if (!fs.statSync(cwd).isDirectory()) throw new Error('--cwd 必须是目录');
  const info = workspaceInfo(cwd);
  if (options.dryRun) {
    const steps = plan.map(stage => describeStep(stage, options, config.agents, info, options.prevReviewPath));
    return { ok: true, status: 0, dryRun: true, mode: options.mode, steps };
  }
  const briefPath = options.briefPath || options.brief;
  const brief = briefPath ? fs.readFileSync(briefPath, 'utf8') : '';
  if (options.mode !== 'review-uncommitted' && !brief.trim()) throw new Error('请提供非空 --brief 文件');
  if (!options.outPath && !options.out) throw new Error('请指定 --out 报告路径');
  const outPath = path.resolve(options.outPath || options.out);
  for (const file of [briefPath, options.config, process.env.CODEX_FUSION_CONFIG, ...options.images]) {
    if (file && path.resolve(file) === outPath) throw new Error('报告路径与输入文件重复');
  }
  const sessionKey = sessionFor(options, outPath, briefPath);
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-fusion-'));
  try {
    const images = validateAndFreezeImages(options.images, tempRoot);
    const gate = plan.some(stage => GATE_MODES.has(stage.mode));
    if (gate && images.length && new Set(images.map(image => image.sha256)).size < 2) {
      throw new Error('请提供不同的原型图和实机截图');
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const context = { options, config, plan, cwd, brief, outPath, sessionKey, images, tempRoot };
    if (!gate) return executePlan(context, info, null);
    return withReviewLock(info, sessionKey, () => {
      return executePlan(context, info, inspectRecentReviewHistory(info, sessionKey));
    });
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

const HELP = `Usage: node fusion.mjs --mode <exec|review|run> [--config <file.json>]
       --cwd <repo> --brief <file> --out <report.md> [--session <id>]
       [--risk normal|high|design] [--tier high|xhigh|max] [--force-tier]
       [--image <file> ...] [--prev-review <r1.md>] [--task-tag <label>] [--dry-run]

exec     只读独立设计（默认）
review   审查当前改动，可附原型和实机图
run      主控可写，按 --risk 选择是否设计、评审与修复
退出码   0 成功，1 运行或协议错误，2 触发轮次上限，3 BLOCK
`;

function parseCliArgs(argv) {
  const options = { images: [] };
  const fields = new Map([
    ['--mode', 'mode'], ['--tier', 'tier'], ['--config', 'config'], ['--session', 'session'],
    ['--risk', 'risk'], ['--cwd', 'cwd'], ['--brief', 'briefPath'], ['--out', 'outPath'],
    ['--task-tag', 'taskTag'], ['--prev-review', 'prevReviewPath'],
  ]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--force-tier') options.forceTier = true;
    else {
      if (!fields.has(arg) && !['--image', '-i', '--isolate'].includes(arg)) throw new Error('未知参数 ' + arg);
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(arg + ' 缺少取值');
      if (arg === '--image' || arg === '-i') options.images.push(value);
      else if (arg !== '--isolate') options[fields.get(arg)] = value;
    }
  }
  return options;
}

export function main(argv, legacy = false) {
  if (argv.includes('-h') || argv.includes('--help')) return process.stdout.write(HELP);
  let result;
  try {
    result = runFusion(parseCliArgs(argv), legacy);
  } catch (err) {
    result = { ok: false, status: 1, errorSummary: err.message };
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exitCode = result.status;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2));
}
