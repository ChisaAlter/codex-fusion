import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { extractReviewVerdict } from '../skills/codex-fusion/scripts/codex-bridge.mjs';

const scripts = fileURLToPath(new URL('../skills/codex-fusion/scripts/', import.meta.url));
const executable = fileURLToPath(new URL('./fixture-agent.mjs', import.meta.url));
const primary = { runtime: 'command', executable, model: 'first' };
const reviewer = { runtime: 'command', executable, model: 'second' };
const read = file => fs.readFileSync(file, 'utf8');
const lines = file => read(file).trim().split('\n').map(line => JSON.parse(line));

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fusion test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const brief = path.join(root, 'brief.md');
  const out = path.join(root, 'result.md');
  const config = path.join(root, 'fusion.json');
  const trace = path.join(root, 'calls.jsonl');
  const data = path.join(root, 'ledger');
  const ledger = path.join(data, 'scoreboard.jsonl');
  const app = path.join(repo, 'app.txt');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(app, 'initial\n');
  git('add', 'app.txt');
  git('commit', '-qm', 'initial');
  fs.writeFileSync(brief, 'implement sample');
  function configure(agents, workflow = {}) {
    fs.writeFileSync(config, JSON.stringify({ agents, workflow }));
  }
  configure({ primary, reviewer });
  const env = { ...process.env, CODEX_FUSION_DATA_DIR: data, FUSION_TEST_TRACE: trace };
  for (const key of ['CONFIG', 'MODEL', 'GATEWAY_URL', 'SESSION', 'CATALOG_PATH', 'CODEX_EXE']) {
    delete env['CODEX_FUSION_' + key];
  }
  function invoke({ mode = 'review', reply = 'PASS', flags = [], legacy = false, exit = 0, output = out } = {}) {
    const script = path.join(scripts, legacy ? 'codex-bridge.mjs' : 'fusion.mjs');
    const args = [script, '--brief', brief, '--out', output, '--cwd', repo, '--mode', mode, ...flags];
    if (!legacy) args.push('--config', config);
    const proc = spawnSync(process.execPath, args, {
      encoding: 'utf8', timeout: 15_000, env: { ...env, FUSION_TEST_REPLY: reply },
    });
    assert.equal(proc.status, exit, proc.stdout + proc.stderr + (proc.error || ''));
    const result = JSON.parse(proc.stdout);
    assert.equal(result.status, exit);
    assert.equal(result.ok, exit === 0);
    return result;
  }
  return { root, app, env, git, configure, invoke, out, trace, ledger };
}

test('normal runs only the primary. Dry runs and invalid configs have no side effects', t => {
  const w = workspace(t);
  const dry = w.invoke({ mode: 'run', flags: ['--dry-run', '--risk', 'design'] });
  assert.deepEqual(dry.steps.map(s => s.mode), ['design', 'design', 'implement', 'review', 'repair', 'review']);
  w.configure({ primary, reviewer: { runtime: 'unknown' } });
  w.invoke({ mode: 'run', exit: 1 });
  w.configure({ primary, reviewer }, { max_review_rounds: 3 });
  w.invoke({ mode: 'run', exit: 1 });
  w.configure({ primary, reviewer: { runtime: 'claude-code', executable: path.join(w.root, 'missing') } });
  w.invoke({ mode: 'run', flags: ['--risk', 'high'], exit: 1 });
  assert.equal(read(w.app), 'initial\n');
  for (const file of [w.ledger, w.trace, w.out]) assert.equal(fs.existsSync(file), false);
  w.configure({ primary, reviewer });
  w.invoke({ mode: 'run' });
  assert.deepEqual(lines(w.trace).map(call => call.mode), ['implement']);
  assert.equal(read(w.app), 'implemented\n');
});

test('two blind proposals, implementation, one repair and closed verification in a real Git repo', t => {
  const w = workspace(t);
  const result = w.invoke({ mode: 'run', flags: ['--risk', 'design'], reply: 'fix' });
  const calls = lines(w.trace);
  assert.deepEqual(calls.map(c => c.readOnly), [true, true, false, true, false, true]);
  assert.deepEqual(calls.map(c => c.model), ['first', 'second', 'first', 'second', 'first', 'second']);
  assert.equal(calls[0].prompt, calls[1].prompt);
  assert.doesNotMatch(calls[1].prompt, /proposal/);
  assert.match(calls[2].prompt, /proposal-first[\s\S]+proposal-second/);
  assert.match(calls[3].prompt, /\+implemented/);
  assert.match(calls[4].prompt, /fix the app/);
  assert.match(calls[5].instructions, /闭集/);
  assert.match(calls[5].prompt, /fix the app[\s\S]+\+fixed/);
  assert.equal(read(w.app), 'fixed\n');
  assert.deepEqual(result.steps.map(s => s.status), [0, 0, 0, 3, 0, 0]);
  assert.equal(extractReviewVerdict(w.out + '.r1.md').verdict, 'BLOCK');
  assert.equal(extractReviewVerdict(w.out).verdict, 'PASS');
  assert.deepEqual(lines(w.ledger).map(r => r.mode), ['design', 'design', 'implement', 'review', 'repair', 'review']);
  assert.equal(w.invoke().round, 1);
});

test('BLOCK, invalid verdict and circuit breaker have distinct exit codes. No third review', t => {
  const w = workspace(t);
  const first = w.invoke({ reply: 'BLOCK', exit: 3 });
  assert.equal(first.processStatus, 0);
  assert.equal(first.round, 1);
  w.git('commit', '--allow-empty', '-qm', 'move HEAD');
  assert.equal(w.invoke({ reply: 'BLOCK', exit: 3 }).round, 2);
  assert.equal(w.invoke({ exit: 2 }).consecutiveFailures, 2);
  assert.equal(lines(w.trace).length, 2);
  assert.equal(extractReviewVerdict(w.out).verdict, 'BLOCK');
  const flags = ['--session', 'independent'];
  assert.equal(w.invoke({ reply: 'missing', flags, exit: 1 }).verdict, null);
  w.invoke({ reply: 'missing', flags, exit: 1 });
  assert.equal(w.invoke({ flags, exit: 2 }).consecutiveBlocks, 0);
  assert.equal(lines(w.trace).length, 4);
});

test('default branch sessions isolate explicit IDs and generic output directories, preserving r1 to r2', t => {
  const w = workspace(t);
  const task = path.join(w.root, 'a');
  w.invoke({ output: path.join(task, 'r1.md'), reply: 'BLOCK', exit: 3 });
  assert.equal(w.invoke({ output: path.join(w.root, 'b', 'r1.md') }).round, 1);
  assert.equal(w.invoke({ output: path.join(task, 'r2.md') }).round, 2);
  w.invoke({ flags: ['--session', 'A'], reply: 'BLOCK', exit: 3 });
  assert.equal(w.invoke({ flags: ['--session', 'B'], output: path.join(w.root, 'b.md') }).round, 1);
  assert.equal(w.invoke({ flags: ['--session', 'A'] }).round, 2);
});

test('feature branch tracks the same changes across commits and a branch switch', t => {
  const w = workspace(t);
  w.git('switch', '-qc', 'feature');
  fs.writeFileSync(w.app, 'changed\n');
  w.invoke({ reply: 'BLOCK', exit: 3 });
  w.git('commit', '-qam', 'update');
  w.git('switch', '-qc', 'next');
  assert.equal(w.invoke({ reply: 'BLOCK', exit: 3 }).round, 2);
  assert.equal(w.invoke({ flags: ['--session', 'other'], exit: 2 }).consecutiveBlocks, 2);
});

test('overlapping CLI calls reserve the same review once and release their claim on exit', t => {
  const w = workspace(t);
  w.env.FUSION_TEST_CONCURRENT = JSON.stringify([
    path.join(scripts, 'fusion.mjs'), '--mode', 'review', '--config', path.join(w.root, 'fusion.json'),
    '--brief', path.join(w.root, 'brief.md'), '--out', w.out,
  ]);
  w.invoke();
  const calls = lines(w.trace);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].concurrent.status, 1);
  assert.match(calls[1].concurrent.errorSummary, /已有审查/);
  assert.deepEqual(fs.readdirSync(path.dirname(w.ledger)), ['scoreboard.jsonl']);
});

test('an overwritten BLOCK cannot be silently attributed to another session', t => {
  const w = workspace(t);
  w.invoke({ reply: 'BLOCK', exit: 3 });
  fs.writeFileSync(w.out, 'different review\n' + read(w.out));
  assert.match(w.invoke({ exit: 1 }).errorSummary, /已被覆盖/);
  assert.equal(lines(w.trace).length, 1);
});

test('run respects a one-round budget before any further write and never replays a failed writer', t => {
  const w = workspace(t);
  w.configure({ primary, reviewer }, { default_review: true, max_review_rounds: 1 });
  w.invoke({ mode: 'run', reply: 'BLOCK', exit: 3 });
  w.invoke({ mode: 'run', exit: 2 });
  w.invoke({ mode: 'run', reply: 'error', flags: ['--session', 'new'], exit: 1 });
  assert.deepEqual(lines(w.trace).map(c => c.mode), ['implement', 'review', 'implement']);
});

test('a reviewer protocol error can be retried without replaying writes', t => {
  const w = workspace(t);
  const run = { mode: 'run', flags: ['--risk', 'high'] };
  w.invoke({ ...run, reply: 'missing', exit: 1 });
  w.invoke(run);
  assert.deepEqual(lines(w.trace).map(c => c.mode), ['implement', 'review', 'review']);
});

test('a supplied report consumes the first round. Invalid or missing reports cannot start a fresh review', t => {
  const w = workspace(t);
  const first = path.join(w.root, 'prior.md');
  const flags = ['--prev-review', first];
  w.invoke({ flags, exit: 1 });
  fs.writeFileSync(first, '<!-- gpt-review-verdict: {"verdict":"PASS","important":-1,"spec_gaps":0} -->');
  w.invoke({ flags, exit: 1 });
  assert.equal(fs.existsSync(w.trace), false);
  fs.writeFileSync(first, '<!-- gpt-review-verdict: {"verdict":"PASS","important":1,"spec_gaps":0} -->');
  assert.equal(w.invoke({ flags, reply: 'BLOCK', exit: 3 }).round, 2);
  w.invoke({ exit: 2 });
  assert.equal(lines(w.trace).length, 1);
});

test('the legacy entry keeps its connection profile, while explicit agents have independent native CLI options', t => {
  const w = workspace(t);
  w.env.CODEX_FUSION_CODEX_EXE = executable;
  assert.equal(w.invoke({ legacy: true }).codexVersion, '0.177.4');
  w.configure({ primary: { runtime: 'codex', executable, model: 'primary-model' }, reviewer: { runtime: 'claude-code', executable, model: 'peer-model' } });
  w.invoke({ mode: 'run', flags: ['--risk', 'high'] });
  w.configure({ reviewer: { runtime: 'gemini', executable }, design: { runtime: 'opencode', executable } });
  w.invoke();
  w.invoke({ mode: 'exec' });
  const [old, codex, claude, gemini, openCode] = lines(w.trace);
  assert.ok(old.args.includes('codex/gpt-6.2-sol'));
  assert.ok(old.args.some(arg => arg.includes('127.0.0.1:3425')));
  assert.ok(old.args.includes('read-only'));
  assert.ok(codex.args.includes('workspace-write'));
  assert.ok(codex.args.includes('primary-model'));
  assert.ok(!codex.args.some(arg => arg.includes('127.0.0.1:3425')));
  assert.ok(claude.args.includes('peer-model'));
  assert.ok(claude.args.includes('Read,Glob,Grep'));
  assert.equal(claude.input.message.role, 'user');
  assert.ok(gemini.args.includes('plan'));
  assert.ok(openCode.args.includes('plan'));
  w.configure({ reviewer: { runtime: 'opencode', executable } });
  assert.equal(w.invoke().verdict.verdict, 'PASS');
  assert.match(w.invoke({ reply: 'error', exit: 1 }).errorSummary, /incomplete/);
});

test('visual review sends ordered ACP content, rejects missing image support and incomplete turns', t => {
  const w = workspace(t);
  const first = path.join(w.root, 'first.gif');
  const second = path.join(w.root, 'second.gif');
  fs.writeFileSync(first, Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64'));
  fs.writeFileSync(second, Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUQAOw==', 'base64'));
  w.configure({ reviewer, visual: { runtime: 'gemini', executable } });
  w.invoke({ flags: ['-i', first, '-i', first], exit: 1 });
  assert.equal(fs.existsSync(w.trace), false);
  const flags = ['-i', first, '-i', second];
  assert.equal(w.invoke({ flags }).role, 'visual');
  const calls = lines(w.trace);
  assert.deepEqual(calls.map(c => c.method), ['initialize', 'session/new', 'session/set_mode', 'session/prompt']);
  assert.equal(calls[2].params.modeId, 'plan');
  assert.deepEqual(calls[3].params.prompt.slice(1).map(p => p.data), [first, second].map(f => fs.readFileSync(f, 'base64')));
  w.configure({ reviewer: { runtime: 'acp', executable, args: ['--acp'], model: 'peer' } });
  assert.match(w.invoke({ flags, reply: 'no-images', exit: 1 }).errorSummary, /图片/);
  assert.match(w.invoke({ flags, reply: 'cancelled', exit: 1 }).errorSummary, /cancelled/);
  assert.equal(lines(w.trace).at(-2).params.modelId, 'peer');
});
