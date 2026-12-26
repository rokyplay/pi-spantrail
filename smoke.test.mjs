import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

async function session(t, settings) {
  const home = mkdtempSync(join(tmpdir(), 'spantrail-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const agent = join(home, 'agent');
  Object.assign(process.env, { HOME: home, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1' });
  if (settings) {
    mkdirSync(join(agent, 'extensions'), { recursive: true });
    writeFileSync(join(agent, 'extensions', 'dcp.json'), JSON.stringify(settings));
  }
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
    if (message.role === 'custom') manager.appendCustomMessageEntry(message.customType, message.content, false);
    else manager.appendMessage(message);
  };
  const user = body => ({ role: 'user', source: 'interactive', content: [text(body)], timestamp: stamp++ });
  const assistant = (content, stopReason = 'stop') => ({
    role: 'assistant', content, stopReason, provider: model.provider, model: model.id, api: model.api, timestamp: stamp++,
  });
  const call = (id, name, args) => assistant([{ type: 'toolCall', id, name, arguments: args }], 'toolUse');
  const reply = (toolCallId, toolName, content, details) => ({
    role: 'toolResult', toolCallId, toolName, content, details, isError: false, timestamp: stamp++,
  });
  const end = message => runner.emitMessageEnd({ type: 'message_end', message });
  async function send(message) {
    add(await end(message) ?? message);
  }
  async function trigger() {
    await send({ role: 'custom', customType: 'dcp-compress-trigger', display: false, content: '/dcp:compress', timestamp: stamp++ });
    return runner.emitContext(messages);
  }
  function seed(live) {
    add(user('old'));
    add(call('a', 'read', { path: 'sample' }));
    const body = '中文🧭'.repeat(600);
    add(reply('a', 'read', [text(body)], {}));
    add(assistant([text('done')]));
    add(user(live));
    return body;
  }
  await runner.emit({ type: 'session_start', reason: 'startup' });
  const compress = runner.getToolDefinition('compress');
  async function submit(id, summaries) {
    const message = call(id, 'compress', { summaries });
    await send(message);
    const result = await compress.execute(id, { summaries }, undefined, undefined, runner.createContext());
    assert.ok(!result.isError);
    await runner.emit({ type: 'tool_execution_end', toolCallId: id, toolName: 'compress', result, isError: false });
    await send(reply(id, 'compress', result.content, result.details));
    return result;
  }
  t.after(() => assert.deepEqual(errors, []));
  return { runner, messages, errors, submit, end, send, trigger, seed, user, text, assistant, call, reply, controller };
}

test('recall labels legacy user text and masks nearby credentials without quoting generated input', async t => {
  const { runner, messages, submit, send, user, call } = await session(t, { recall: 'allow' });
  const legacy = user('green meadow\npassword: placeholder');
  delete legacy.source;
  await send(legacy);
  await send({ ...user('green notification'), source: 'extension' });
  await send(user('current request'));
  await runner.emitContext(messages);
  await submit('preview', []);
  await runner.emitContext(messages);
  const resultBlock = await submit('commit', ['archived', null]);
  assert.equal(resultBlock.details.dcpCompression.messagesCompressed, 2);
  await runner.emitContext(messages);
  const params = { query: 'green', role: 'user' };
  await send(call('lookup', 'recall', params));
  const result = await runner.getToolDefinition('recall').execute('lookup', params, undefined, undefined, runner.createContext());
  assert.match(result.content[0].text, /source not recorded.*green meadow.*\[redacted\]/u);
  assert.doesNotMatch(result.content[0].text, /placeholder|notification/u);
});

const range = (from, to, summary) => ({ from, to, summary });

test('stock Pi previews and compresses a completed step without changing the live request', async t => {
  const { runner, messages, errors, submit, end, seed, assistant } = await session(t);
  const body = seed('live');
  const before = structuredClone(messages);
  assert.deepEqual(await runner.emitContext(messages), before);
  assert.deepEqual(errors, []);
  const bytes = Buffer.byteLength(`read${JSON.stringify({ path: 'sample' })}${body}done`);
  const probe = await submit('preview', []);
  assert.match(probe.content[0].text, /Preview: 4 spans, 5 messages\./u);
  const preview = await runner.emitContext(structuredClone(messages));
  assert.deepEqual(preview.slice(0, -1), messages.slice(0, -1));
  assert.match(preview.at(-1).content.at(-1).text, /\[DCP preview .*\n• 1 user\n• 2–3: 2 read \| 3 reply\n• 4 user\n/u);
  assert.doesNotMatch(JSON.stringify(messages), /DCP preview/u);
  const result = await submit('commit', [range(2, 3, '中文读取完成🧭。')]);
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
  assert.match(commit.arguments.summaries[0].summary, /duplicate of saved summary omitted/u);
  assert.deepEqual(messages.at(-2).content[0].arguments.summaries, [range(2, 3, '中文读取完成🧭。')]);
  const empty = assistant([]);
  const answer = await end(empty);
  assert.match(answer.content[0].text, /Compressed 3 earlier messages.*original request/u);
  assert.deepEqual(empty.content, []);
  assert.equal(await end(assistant([])), undefined);
});

test('manual compression adds one visible result to a thinking-only response and preserves measured input', async t => {
  const { seed, trigger, submit, runner, messages, end, assistant } = await session(t);
  seed('整理历史');
  await trigger();
  const result = await submit('manual', [range(2, 3, '已完成读取')]);
  await runner.emitContext(messages);
  let redraws = 0;
  const row = () => runner.getToolDefinition('compress').renderResult(result, {}, {}, { toolCallId: 'manual', invalidate() { redraws++; } }).render(180).join('');
  row();
  const thought = { type: 'thinking', thinking: '...', thinkingSignature: 'test' };
  const message = { ...assistant([thought]), usage: { input: 19, cacheRead: 32, cacheWrite: 4 } };
  const answer = await end(message);
  assert.deepEqual(answer.content[0], thought);
  assert.match(answer.content[1].text, /3 条历史消息/u);
  assert.doesNotMatch(answer.content[1].text, /原请求/u);
  assert.equal(redraws, 1);
  assert.match(row(), /Input after: 55 tokens/u);
  assert.deepEqual(answer.usage, message.usage);
});

test('a short request can be previewed, then compressed after another turn and compressed again', async t => {
  const { runner, messages, send, user, submit } = await session(t);
  await send(user('first'));
  await runner.emitContext(messages);
  const first = await submit('first-preview', []);
  assert.match(first.content[0].text, /Preview: 1 span, 1 message\./u);
  await runner.emitContext(messages);
  await send(user('inserted'));
  await runner.emitContext(messages);
  const result = await submit('first-submit', ['first request']);
  assert.ok(result.details.dcpCompression.netBytes < 0);
  const projected = await runner.emitContext(messages);
  assert.match(projected[0].content, /first request/u);
  assert.deepEqual(projected[3], messages[3]);
  await submit('second-preview', []);
  await runner.emitContext(messages);
  await submit('second-submit', ['revised request']);
  const revised = await runner.emitContext(messages);
  assert.match(revised[0].content, /revised request/u);
  assert.ok(revised.some(message => message.content[0]?.text === 'inserted'));
  assert.equal(messages[0].content[0].text, 'first');
});

test('an empty directory and an unselected short user input still give a visible outcome', async t => {
  const { runner, messages, trigger, send, user, assistant, text, submit, end } = await session(t);
  await trigger();
  assert.match((await end(assistant([]))).content[0].text, /No finished work qualified/u);
  await send(user('live'));
  await runner.emitContext(messages);
  await submit('empty', []);
  await runner.emitContext(messages);
  assert.match((await end(assistant([text(' \n')]))).content.at(-1).text, /Preview only/u);
});

test('a 204-message preview survives a fresh projection, intervening tools and new input', async t => {
  const { runner, messages, send, submit, user, assistant, text, call, reply } = await session(t);
  for (let i = 0; i < 204; i++) await send(assistant([text(`step ${i}`)]));
  const before = structuredClone(messages);
  await runner.emitContext(messages);
  const probe = await submit('preview', []);
  assert.match(probe.content[0].text, /204 messages/u);
  await runner.emitContext(messages);
  await send(call('intervening', 'read', {}));
  await send(reply('intervening', 'read', [text('new result')], {}));
  await send(user('new input'));
  await runner.emit({ type: 'session_tree' });
  await runner.emitContext(messages);
  const result = await submit('selected', [range(1, 204, 'original work')]);
  assert.equal(result.details.dcpCompression.messagesCompressed, 204);
  const projected = await runner.emitContext(messages);
  assert.equal(projected[0].customType, 'dcp-history-summary');
  assert.equal(projected.at(-3).content[0].text, 'new input');
  assert.ok(projected.some(message => message.toolCallId === 'intervening'));
  assert.deepEqual(messages.slice(0, 204), before);
});

test('a manual skip is visible; an automatic directory submits once and returns to the live request', async t => {
  const { runner, messages, seed, trigger, submit, end, assistant, send, text, user } = await session(t);
  seed('manual');
  const manual = await trigger();
  assert.match(manual.at(-1).content, /end this manual request/u);
  const skipped = await end(assistant([]));
  assert.match(skipped.content[0].text, /No summary was submitted/u);
  assert.doesNotMatch(skipped.content[0].text, /original request/u);
  await send({ ...assistant([text('done')]), usage: { totalTokens: 9100 } });
  await send(user('live'));
  const offered = await runner.emitContext(messages);
  assert.match(offered.at(-1).content[0].text, /resume the original task/u);
  await submit('automatic', [range(2, 3, 'read complete')]);
  const result = await runner.emitContext(messages);
  assert.doesNotMatch(JSON.stringify(result), /DCP preview|manual request complete/u);
  assert.match((await end(assistant([]))).content[0].text, /original request/u);
});

test('automatic preview alone covers an empty length stop in this turn', async t => {
  const { runner, messages, seed, assistant, end } = await session(t);
  seed('live');
  messages.at(-2).usage = { totalTokens: 9100 };
  assert.match(JSON.stringify((await runner.emitContext(messages)).at(-1)), /DCP preview/u);
  const answer = await end(assistant([], 'length'));
  assert.equal(answer.stopReason, 'length');
  assert.match(answer.content[0].text, /Preview only.*original request/u);
});

test('a normal tool after compression gets no inserted text and the final reply still reports compression', async t => {
  const { runner, trigger, submit, seed, end, send, text, assistant, call, reply, messages } = await session(t);
  seed('live');
  await trigger();
  await submit('commit', [range(2, 3, 'done')]);
  await runner.emitContext(messages);
  const next = call('continue', 'read', { path: 'sample' });
  await send(next);
  assert.deepEqual(messages.at(-1), next);
  await send(reply('continue', 'read', [text('ok')], {}));
  await runner.emitContext(messages);
  assert.match((await end(assistant([]))).content[0].text, /Compressed 3 earlier messages/u);
});

test('existing answers, interruptions and later turns keep their own messages', async t => {
  const { runner, trigger, seed, end, send, text, assistant, messages, user, controller } = await session(t);
  seed('live');
  for (const message of [assistant([text('done')]), assistant([], 'error'), assistant([], 'aborted')]) {
    await trigger();
    assert.equal(await end(message), undefined);
  }
  await trigger();
  await send({ role: 'custom', customType: 'subagent-notify', content: 'done', display: false, timestamp: Date.now() });
  await runner.emitContext(messages);
  assert.equal(await end(assistant([])), undefined);
  await trigger();
  await send(user('different'));
  assert.equal(await end(assistant([])), undefined);
  await trigger();
  await runner.emit({ type: 'agent_end', messages });
  assert.equal(await end(assistant([])), undefined);
  await trigger();
  controller.abort();
  assert.equal(await end(assistant([])), undefined);
});
