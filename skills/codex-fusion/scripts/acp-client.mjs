// One ACP v1 session per invocation. The subprocess keeps the public synchronous bridge API intact.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { TIMEOUT_MS } from './fusion-config.mjs';

async function promptAgent(agent, request) {
  const args = agent.args || [];
  const jsEntry = /\.[cm]?js$/i.test(agent.executable);
  const child = jsEntry
    ? spawn(process.execPath, [agent.executable, ...args], { windowsHide: true })
    : spawn(agent.executable, args, { windowsHide: true });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', data => { stderr = (stderr + data).slice(-1000); });
  const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS[request.tier] - 1500);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let id = 0;
  let text = '';
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  async function rpc(method, params) {
    send({ id: ++id, method, params });
    while (true) {
      const { done, value } = await lines.next();
      if (done) throw new Error('ACP 进程提前结束 ' + stderr);
      if (!value.trim()) continue;
      const message = JSON.parse(value);
      if (message.method && message.id != null) {
        if (message.method === 'session/request_permission') {
          send({ id: message.id, result: { outcome: { outcome: 'cancelled' } } });
        } else {
          send({ id: message.id, error: { code: -32601, message: 'Unsupported client method' } });
        }
        continue;
      }
      if (message.method === 'session/update' && method === 'session/prompt' && message.params?.sessionId === params.sessionId) {
        const update = message.params.update;
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
          if (update._meta?.reset) text = '';
          text += update.content.text;
        }
      }
      if (message.id !== id) continue;
      if (message.error) throw new Error(method + ' ' + message.error.message);
      return message.result;
    }
  }

  try {
    await once(child, 'spawn');
    const hello = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} });
    if (hello.protocolVersion !== 1) throw new Error('需要 ACP v1');
    if (request.images.length && !hello.agentCapabilities?.promptCapabilities?.image) {
      throw new Error('该 ACP Agent 未声明图片输入能力');
    }
    const session = await rpc('session/new', { cwd: process.cwd(), mcpServers: [] });
    const { sessionId } = session;
    const modeId = request.readOnly ? agent.readMode || 'plan' : agent.writeMode;
    if (modeId && session.modes?.currentModeId !== modeId) {
      await rpc('session/set_mode', { sessionId, modeId });
    }
    if (agent.model && agent.model !== session.models?.currentModelId) {
      const modelOption = session.configOptions?.find(option => option.category === 'model');
      if (modelOption) {
        await rpc('session/set_config_option', { sessionId, configId: modelOption.id, value: agent.model });
      } else {
        await rpc('session/set_model', { sessionId, modelId: agent.model });
      }
    }
    const prompt = [{ type: 'text', text: [request.instructions, request.prompt].filter(Boolean).join('\n\n') }];
    for (const image of request.images) {
      prompt.push({ type: 'image', mimeType: image.mime, data: fs.readFileSync(image.path, 'base64') });
    }
    const reply = await rpc('session/prompt', { sessionId, prompt });
    if (reply.stopReason !== 'end_turn') throw new Error('ACP 未正常结束 ' + reply.stopReason);
    return { text, usage: reply.usage };
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    child.kill('SIGKILL');
  }
}

try {
  const agent = JSON.parse(process.argv[2]);
  const request = JSON.parse(fs.readFileSync(0, 'utf8'));
  const result = await promptAgent(agent, request);
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stderr.write(error.message);
  process.exitCode = 1;
}
