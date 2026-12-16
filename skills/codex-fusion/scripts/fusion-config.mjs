import fs from 'node:fs';
import path from 'node:path';

const RUNTIMES = ['host', 'codex', 'claude-code', 'gemini', 'opencode', 'acp', 'command'];
const ROLES = ['primary', 'reviewer', 'design', 'visual'];
export const TIMEOUT_MS = { high: 240_000, xhigh: 360_000, max: 540_000 };

function checkKeys(value, allowed, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(name + ' 必须是 JSON 对象');
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error('未知配置项 ' + name + '.' + key);
  }
}

function parseAgent(role, spec, configDir) {
  const name = 'agents.' + role;
  const fields = ['runtime', 'model', 'executable', 'args', 'effort'];
  if (spec?.runtime === 'acp') fields.push('readMode', 'writeMode');
  checkKeys(spec, fields, name);
  if (!RUNTIMES.includes(spec.runtime)) throw new Error(name + '.runtime 必须为 ' + RUNTIMES.join(' / '));
  if (spec.runtime === 'host' && (role !== 'primary' || Object.keys(spec).length !== 1)) {
    throw new Error('host 仅用于已在运行的主控，模型由宿主选择');
  }
  for (const key of ['model', 'executable', 'effort', 'readMode', 'writeMode']) {
    if (key in spec && (typeof spec[key] !== 'string' || !spec[key].trim())) {
      throw new Error(name + '.' + key + ' 必须是非空字符串');
    }
  }
  if ('effort' in spec && (!['codex', 'claude-code'].includes(spec.runtime) || !Object.hasOwn(TIMEOUT_MS, spec.effort))) {
    throw new Error(name + '.effort 适用于 codex / claude-code，取 high、xhigh 或 max');
  }
  const external = spec.runtime === 'command' || spec.runtime === 'acp';
  if (external && !spec.executable) throw new Error(name + '.executable 必填');
  if ('args' in spec && (!external || !Array.isArray(spec.args) || !spec.args.every(v => typeof v === 'string'))) {
    throw new Error(name + '.args 仅用于 command / acp，必须是字符串数组');
  }
  const agent = { ...spec };
  if (agent.executable && /[\\/]/.test(agent.executable)) agent.executable = path.resolve(configDir, agent.executable);
  if (spec.runtime === 'codex') agent.model ??= process.env.CODEX_FUSION_MODEL?.trim() || undefined;
  return agent;
}

export function loadConfig(configPath, legacy = false) {
  const file = configPath || process.env.CODEX_FUSION_CONFIG?.trim();
  const config = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  checkKeys(config, ['agents', 'workflow'], 'config');
  const specs = config.agents === undefined ? {} : config.agents;
  checkKeys(specs, ROLES, 'agents');
  const agents = {};
  if (!('primary' in specs)) specs.primary = { runtime: 'host' };
  if (!('reviewer' in specs)) specs.reviewer = { runtime: 'codex' };
  for (const [role, spec] of Object.entries(specs)) {
    agents[role] = parseAgent(role, spec, file ? path.dirname(path.resolve(file)) : process.cwd());
  }
  if (legacy && !file) {
    agents.reviewer.legacy = true;
    agents.reviewer.model ||= 'codex/gpt-6.2-sol';
  }
  agents.design ??= agents.reviewer;
  agents.visual ??= agents.reviewer;

  const defaults = { default_review: false, blind_design: true, max_review_rounds: 2 };
  if ('workflow' in config) checkKeys(config.workflow, Object.keys(defaults), 'workflow');
  const workflow = { ...defaults, ...config.workflow };
  if (typeof workflow.default_review !== 'boolean' || typeof workflow.blind_design !== 'boolean') {
    throw new Error('default_review 和 blind_design 必须是布尔值');
  }
  if (![1, 2].includes(workflow.max_review_rounds)) throw new Error('max_review_rounds 只能取 1 或 2');
  return { agents, workflow };
}
