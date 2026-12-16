import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const output = value => process.stdout.write(JSON.stringify(value) + '\n');
const record = value => fs.appendFileSync(process.env.FUSION_TEST_TRACE, JSON.stringify(value) + '\n');
const verdict = kind => '<!-- gpt-review-verdict: ' + JSON.stringify({
  verdict: kind, important: kind === 'BLOCK' ? 1 : 0, spec_gaps: 0,
}) + ' -->';

if (args.includes('--version')) {
  console.log('codex-cli 0.177.4');
  process.exit(0);
}

const response = process.env.FUSION_TEST_REPLY || 'PASS';
if (args.includes('--acp')) {
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    record({ method, params });
    let result = {};
    if (method === 'initialize') {
      result = { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: response !== 'no-images' } } };
    }
    if (method === 'session/new') result = { sessionId: 'test', modes: { currentModeId: 'default' } };
    if (method === 'session/prompt') {
      for (const text of ['review\n', verdict('PASS')]) {
        const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } };
        output({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'test', update } });
      }
      result = { stopReason: response === 'cancelled' ? 'cancelled' : 'end_turn' };
    }
    output({ jsonrpc: '2.0', id, result });
  }
  process.exit(0);
}

const input = fs.readFileSync(0, 'utf8');
const tokens = { input_tokens: 45 };
const text = verdict('PASS');
if (args.includes('exec')) {
  record({ args, input });
  fs.writeFileSync(args[args.indexOf('-o') + 1], text);
  output({ type: 'turn.completed', usage: tokens });
} else if (args.includes('-p')) {
  record({ args, input: JSON.parse(input) });
  output({ type: 'assistant', message: { content: 'intermediate' } });
  output({ type: 'result', subtype: 'success', result: text, usage: tokens });
} else if (args.includes('run')) {
  record({ args, input });
  output({ type: 'text', part: { text: text.slice(0, 12) } });
  output({ type: 'text', part: { text: text.slice(12) } });
  output({ type: 'step_finish', part: { tokens } });
  if (response === 'error') output({ type: 'error', error: { message: 'incomplete' } });
} else if (args.includes('--approval-mode')) {
  record({ args, input });
  output({ response: text, stats: tokens });
} else {
  const request = JSON.parse(input);
  record(request);
  if (process.env.FUSION_TEST_CONCURRENT) {
    const { FUSION_TEST_CONCURRENT, ...env } = process.env;
    const other = spawnSync(process.execPath, JSON.parse(FUSION_TEST_CONCURRENT), { env, encoding: 'utf8' });
    record({ concurrent: JSON.parse(other.stdout) });
  }
  if (response === 'error') {
    console.error('503 Service Unavailable');
    process.exit(1);
  }
  if (request.mode === 'design') {
    output({ text: 'proposal-' + request.model });
  } else if (!request.readOnly) {
    fs.writeFileSync('app.txt', request.mode === 'repair' ? 'fixed\n' : 'implemented\n');
    output({ text: 'done-' + request.mode });
  } else if (response === 'fix') {
    const fixed = fs.readFileSync('app.txt', 'utf8').trim() === 'fixed';
    output({ text: fixed ? verdict('PASS') : 'fix the app\n' + verdict('BLOCK') });
  } else if (response === 'missing') {
    output({ text: 'missing marker' });
  } else {
    output({ text: verdict(response), usage: tokens });
  }
}
