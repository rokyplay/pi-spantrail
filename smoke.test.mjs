import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('stock Pi previews and compresses a completed step without changing the live request', async t => {
  const home = mkdtempSync(join(tmpdir(), 'spantrail-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const agent = join(home, 'agent');
  Object.assign(process.env, { HOME: home, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1' });
  const sdk = await import('@earendil-works/pi-coding-agent');
  const loaded = await sdk.discoverAndLoadExtensions([import.meta.dirname], home, agent);
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  const manager = sdk.SessionManager.inMemory(home);
  const runner = new sdk.ExtensionRunner(loaded.extensions, loaded.runtime, home, manager, {});
  const model = { provider: 'offline', id: 'synthetic', api: 'anthropic-messages', contextWindow: 10000, maxTokens: 1000 };
  const errors = [];
  const controller = new AbortController();
  runner.onError(error => errors.push(error));
  let active = ['compress', 'recall', 'read'];
  runner.bindCore({
    refreshTools() {}, appendEntry: (key, data) => manager.appendCustomEntry(key, data),
    getActiveTools: () => active.slice(), setActiveTools: names => { active = names; },
    getAllTools: () => [{ name: 'compress' }, { name: 'recall' }, { name: 'read', sourceInfo: { source: 'builtin', path: 'builtin:read' } }],
  }, {
    getModel: () => model, isProjectTrusted: () => false, getSignal: () => controller.signal, abort: () => controller.abort(),
    getContextUsage: () => { throw new Error('DCP must not query inferred context usage'); },
  });
  const messages = [];
  let stamp = Date.now();
  const text = text => ({ type: 'text', text });
  const add = message => {
    messages.push(message);
    manager.appendMessage(message);
  };
  const user = body => ({ role: 'user', source: 'interactive', content: [text(body)], timestamp: stamp++ });
  const assistant = (content, stopReason = 'stop') => ({
    role: 'assistant', content, stopReason, provider: model.provider, model: model.id, api: model.api, timestamp: stamp++,
  });
  const call = (id, name, args) => assistant([{ type: 'toolCall', id, name, arguments: args }], 'toolUse');
  const reply = (toolCallId, toolName, content, details) => ({
    role: 'toolResult', toolCallId, toolName, content, details, isError: false, timestamp: stamp++,
  });
  add(user('old'));
  add(call('a', 'read', { path: 'sample' }));
  const body = '中文🧭'.repeat(600);
  add(reply('a', 'read', [text(body)], {}));
  add(assistant([text('done')]));
  add(user('live'));
  const before = structuredClone(messages);
  await runner.emit({ type: 'session_start', reason: 'startup' });
  const compress = runner.getToolDefinition('compress');
  async function submit(id, summaries) {
    const message = call(id, 'compress', { summaries });
    add(await runner.emitMessageEnd({ type: 'message_end', message }) ?? message);
    const result = await compress.execute(id, { summaries }, undefined, undefined, runner.createContext());
    assert.ok(!result.isError);
    await runner.emit({ type: 'tool_execution_end', toolCallId: id, toolName: 'compress', result, isError: false });
    add(reply(id, 'compress', result.content, result.details));
    return result;
  }
  assert.deepEqual(await runner.emitContext(messages), before);
  assert.deepEqual(errors, []);
  const bytes = Buffer.byteLength(`read${JSON.stringify({ path: 'sample' })}${body}done`);
  const probe = await submit('preview', []);
  assert.match(probe.content[0].text, /Preview: 1 span, 3 messages\./u);
  const preview = await runner.emitContext(structuredClone(messages));
  assert.deepEqual(preview.slice(0, -1), messages.slice(0, -1));
  assert.match(preview.at(-1).content.at(-1).text, /\[DCP preview .*\n• 2–4 read\+reply\n/u);
  assert.doesNotMatch(JSON.stringify(messages), /DCP preview/u);
  const result = await submit('commit', ['中文读取完成🧭。']);
  const projected = await runner.emitContext(messages);
  assert.deepEqual(errors, []);
  const details = result.details.dcpCompression;
  assert.equal(details.compressedBytes, bytes);
  assert.equal(details.summaryBytes, Buffer.byteLength(projected[1].content));
  const commit = projected.at(-2).content[0];
  assert.equal(details.netBytes, bytes - details.summaryBytes - Buffer.byteLength(commit.name + JSON.stringify(commit.arguments) + result.content[0].text));
  assert.ok(details.netBytes > 0);
  assert.doesNotMatch(JSON.stringify([probe.content, preview.at(-1).content, result.content]), /token|estimate|bytes|unknown|unavailable|~/iu);
  assert.equal(projected[1].customType, 'dcp-history-summary');
  assert.deepEqual(projected[2], before.at(-1));
  assert.deepEqual(messages.slice(0, before.length), before);
});
