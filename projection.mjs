import { createHash, randomBytes } from 'node:crypto';
import { beginsTurn, boundaryFacts, candidates, completedBatch, compressionBytes, conflictIndex, historySummary, inputLabel, recoverBlocks, requestInput, stored, subagentTools, tools } from './units.mjs';
import { foldReads, recallText, recoveryCost, validQuery } from './readbacks.mjs';

const projections = new WeakMap();
const stale = 'Preview changed or expired. Nothing compressed.';
const already = 'Already checked this work. Nothing compressed.';

export { historySummary };

export function cleanReceipt(text) {
  text = text.replace(/ Stop(?: if no directory follows|; do not retry)?\.$/u, '');
  if (text === 'Manual mode: wait for /dcp:compress.') return 'Manual mode. Nothing compressed.';
  if (/^Input(?: after)?: \d+(?: → \d+ tokens \([+-]?\d+\)| tokens) · (?:Compressed |Preview: )/u.test(text)) return text;
  if (!/\b(?:tokens?|bytes?)\b|Metrics unavailable/iu.test(text)) return text;
  const counts = text.match(/^Compressed \d+ messages? into \d+ summar(?:y|ies)/u);
  if (counts) return `${counts[0]}.`;
  const preview = text.match(/^Preview: \d+ spans?(?:, \d+ messages?)?/u);
  if (preview) return `${preview[0]}.`;
  return 'Historical compression result.';
}

export function lastRequestUsage(ctx, messages = ctx.sessionManager.buildSessionProjection().messages) {
  const model = ctx.model;
  const last = messages.findLast(message => ['assistant', 'compactionSummary', 'branchSummary'].includes(message.role));
  if (!model || last?.role !== 'assistant' || last.provider !== model.provider || last.model !== model.id ||
      !['stop', 'length', 'toolUse'].includes(last.stopReason)) return;
  const tokens = last.usage?.totalTokens;
  if (last.usage?.estimated || !Number.isSafeInteger(tokens) || tokens <= 0) return;
  return { tokens, contextWindow: model.contextWindow };
}

export function resetProjection(state) {
  projections.delete(state);
}

function canExtend(state, messages, previous) {
  if (!previous || previous.session !== state.sessionId || previous.refs !== state.messageIds.byRawId ||
      previous.source.length !== state.messageIds.byIndex.size || previous.source.length > messages.length ||
      previous.tools !== state.toolParameters.size || previous.blocks.length !== state.prune.messages.blocksById.size) return false;
  for (const [block, disabled, active] of previous.blocks) {
    if (block !== state.prune.messages.blocksById.get(block.blockId) || block.deactivatedByUser !== disabled || block.active !== active) return false;
  }
  return previous.source.every((message, index) => messages[index] === message);
}

function overlapsTools(state, tail, orphaned) {
  const seen = id => state.toolParameters.has(id) || orphaned.has(id);
  return tail.some(message => (message.role === 'toolResult' && seen(message.toolCallId)) || tools(message).some(part => seen(part.id)));
}

function appendTools(state, tail, offset, ops) {
  const next = { ...state, toolParameters: new Map() };
  ops.syncToolCache(next, tail);
  ops.buildToolIdList(next, tail);
  for (const [id, entry] of next.toolParameters) {
    entry.userTurn += state.currentUserTurn;
    entry.assistantIndex += offset;
    if (entry.resultIndex !== undefined) entry.resultIndex += offset;
    state.toolParameters.set(id, entry);
  }
  state.currentUserTurn += next.currentUserTurn;
  for (const id of next.toolIdList) state.toolIdList.push(id);
}

function editMask(manager, previous) {
  for (let id = manager.getLeafId(); id;) {
    if (id === previous?.leaf) return previous.edits;
    const entry = manager.getEntry(id);
    if (!entry) return;
    if (entry.type === 'context_edit') {
      const { entries } = manager.buildSessionProjection();
      const changed = new Set(entries.filter(({ sourceEntry }) => sourceEntry.type === 'context_edit').map(({ sourceEntry }) => sourceEntry.targetId));
      const targets = new Map();
      const removedTools = new Set();
      const changes = [];
      let index = 0;
      for (const { sourceEntry, messages } of entries) {
        if (sourceEntry.type === 'context_edit') {
          const position = targets.get(sourceEntry.targetId);
          if (position !== undefined) changes.push([position, index]);
        } else if (changed.has(sourceEntry.id)) {
          targets.set(sourceEntry.id, messages.length ? index : index - 0.5);
          const original = sourceEntry.message;
          if (!messages.length && original?.role === 'toolResult') removedTools.add(original.toolCallId);
          for (const call of tools(original)) {
            if (!tools(messages[0]).some(part => part.id === call.id && part.name === call.name)) removedTools.add(call.id);
          }
        }
        for (const message of messages) if (message.role !== 'system') index++;
      }
      return { positions: new Set(changes.map(([position]) => position)), changes, removedTools };
    }
    id = entry.parentId;
  }
  return { positions: new Set(), changes: [], removedTools: new Set() };
}

function syncBlocks(state, messages, ops, edits, index, manager) {
  const keys = new Set();
  for (const ref of state.messageIds.byIndex.values()) {
    const key = state.messageIds.byRef.get(ref);
    if (key !== undefined) keys.add(key);
  }
  state.prune.tools = new Map([...state.prune.tools].filter(([id]) => state.toolParameters.has(id) && !index.conflicts.has(id)));
  state.messageIds.byRawId = new Map([...state.messageIds.byRawId].filter(([key]) => keys.has(key)));
  state.messageIds.byRef = new Map([...state.messageIds.byRawId].map(([key, ref]) => [ref, key]));
  for (const anchors of Object.values(state.nudges)) {
    for (const key of anchors) if (!keys.has(key)) anchors.delete(key);
  }
  ops.syncCompressionBlocks(state, messages);
  return recoverBlocks(state, messages, index, edits, ops, manager);
}

export function prepareHistory(state, messages, ops, config, manager) {
  const previous = projections.get(state);
  projections.delete(state);
  const edits = editMask(manager, previous);
  if (!edits) return;
  const edited = edits.positions;
  const offset = previous?.edits === edits && canExtend(state, messages, previous) ? previous.source.length : 0;
  const tail = offset ? messages.slice(offset) : messages;
  const reuse = offset > 0 && !overlapsTools(state, tail, previous.orphaned);
  const counters = offset ? previous.counters : new Map();
  ops.assignMessageRefs(state, messages, offset, counters);
  const orphaned = reuse ? previous.orphaned : new Set(edits.removedTools);
  const conflicts = conflictIndex(messages, reuse ? offset : 0, reuse ? previous.index : undefined);
  let recovery;
  if (reuse) {
    if (tail.length) appendTools(state, tail, offset, ops);
    recovery = previous.recovery;
  } else {
    for (const id of edits.removedTools) conflicts.conflicts.add(id);
    ops.syncToolCache(state, messages);
    ops.buildToolIdList(state, messages);
    recovery = syncBlocks(state, messages, ops, edits, conflicts, manager);
  }
  const starts = reuse ? previous.starts : [];
  let lastWork = reuse ? previous.lastWork : -1;
  let lastCheck = reuse ? previous.lastCheck : -1;
  for (let i = reuse ? offset : 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === 'toolResult' && !state.toolParameters.has(message.toolCallId)) orphaned.add(message.toolCallId);
    if (beginsTurn(messages, i)) {
      starts.push(i);
      lastWork = lastCheck = -1;
    }
    if (message.customType === 'dcp-compress-trigger' || tools(message).some(call => call.name === 'compress')) lastCheck = i;
    else if (message.role === 'assistant' && !tools(message).some(call => call.name === 'recall')) lastWork = i;
  }
  const turnRef = state.messageIds.byIndex.get(starts.at(-1));
  const sameTurn = previous && previous.session === state.sessionId && previous.turnRef === turnRef && previous.edited === edited;
  const repeated = sameTurn && messages.length === previous.source.length && manager.getLeafId() === previous.leaf;
  const history = {
    recovery, edits, edited,
    session: state.sessionId, source: messages.slice(), counters, orphaned, starts, ops, lastWork, lastCheck,
    protectedAt: config.turnProtection ? starts[Math.max(0, starts.length - config.turnProtection)] ?? 0 : messages.length,
    successful: index => completedBatch(state, messages, conflicts.conflicts, index, true),
    fold: reuse ? previous.fold : undefined,
    turnRef, offered: sameTurn ? previous.offered : undefined,
    pending: sameTurn ? previous.pending : undefined,
    stamp: repeated ? previous.stamp : undefined,
    refs: state.messageIds.byRawId, tools: state.toolParameters.size, index: conflicts, conflicts: conflicts.conflicts,
    blocks: reuse ? previous.blocks : Array.from(state.prune.messages.blocksById.values(), block => [block, block.deactivatedByUser, block.active]),
  };
  projections.set(state, history);
  return history;
}

export function readProjection(state, history, config, trusted) {
  history.duplicates = [];
  if (!trusted?.size || !history.ops.proofs.size) history.fold = undefined;
  const input = trusted?.size && history.ops.proofs.size ? foldReads(state, history, config, trusted) : history.source;
  const graph = state.prune.messages;
  history.at = i => {
    const block = graph.blocksById.get(graph.activeByAnchorIndex.get(i));
    if (block) return { content: historySummary(block.summary) };
    return graph.byMessageIndex.get(i)?.activeBlockIds.length ? undefined : input[i];
  };
  return input;
}

export function allowNudge(state, config, urgent) {
  const history = projections.get(state);
  if (!history) return false;
  const messages = history.source;
  const recent = Math.max(history.lastCheck, history.offered ?? -1);
  if (!history.stamp && recent >= 0 && messages.length - 1 - recent < Math.max(3, config.compress.nudgeFrequency)) return false;
  const last = messages.at(-1);
  let target = messages.length - 1;
  if (last.role === 'toolResult') {
    const batch = state.toolParameters.get(last.toolCallId);
    if (!batch || batch.tool === 'compress' || batch.tool === 'recall') return false;
    target = batch.assistantIndex;
    if (messages.length !== target + tools(messages[target]).length + 1 || !completedBatch(state, messages, history.conflicts, target)) return false;
  } else if (last.role !== 'user' || history.starts.at(-1) !== target) return false;
  if (urgent) {
    history.urgent = true;
    return false;
  }
  const otherRole = last.role === 'toolResult' ? 'user' : 'assistant';
  const anchors = otherRole === 'user' ? state.nudges.turnAnchors : state.nudges.iterationAnchors;
  for (let i = target - 1; i >= 0 && target - i < config.compress.nudgeFrequency; i--) {
    if (messages[i].role !== otherRole || state.prune.messages.byMessageIndex.get(i)?.activeBlockIds.length) continue;
    if (anchors.has(state.messageIds.byRef.get(state.messageIds.byIndex.get(i)))) return false;
  }
  return candidates(state, config, history).spans.length > 0;
}

function appendNote(message, note) {
  const content = message.content;
  if (typeof content === 'string') return { ...message, content: `${content}\n${note}` };
  const parts = content.slice();
  const last = parts.at(-1);
  if (last?.type === 'text') parts[parts.length - 1] = { ...last, text: `${last.text}\n${note}` };
  else parts.push({ type: 'text', text: note });
  return { ...message, content: parts };
}

const knownTools = new Set(['read', 'ls', 'find', 'grep', 'bash', 'edit', 'write', ...subagentTools, 'contact_supervisor', 'interactive_shell', 'enable_interactive_shell', 'compress', 'recall', 'tool_search', 'skill_search', 'lsp_diagnostics', 'lsp_hover', 'lsp_definition', 'lsp_references', 'lsp_symbols']);

const notices = new Map([['subagent-notify', 'job notice'], ['subagent-incremental-child-notify', 'child notice'],
  ['interactive-shell-transfer', 'shell transfer'], ['dcp-history-summary', 'summary']]);

function directory(history, spans, mode) {
  const rows = [];
  for (const [i, span] of spans.entries()) {
    const from = history.position(span.first);
    const to = from + span.count;
    const counts = new Map();
    const add = name => counts.set(name, (counts.get(name) ?? 0) + 1);
    for (let j = from; j < to; j++) {
      const message = history.visible[j];
      if (message.role === 'toolResult') continue;
      if (message.role === 'custom') add(notices.get(message.customType) ?? 'notice');
      else if (message.role === 'user') add('user');
      else {
        const calls = tools(message);
        if (!calls.length) add('reply');
        for (const call of calls) add(knownTools.has(call.name) ? call.name : 'tool');
      }
    }
    const label = [...counts].map(([key, n]) => n > 1 ? `${key}×${n}` : key).join('+');
    if (mode !== 'range' || spans[i - 1]?.last !== span.first - 1) rows.push({ labels: [], bytes: 0 });
    const row = rows.at(-1);
    row.labels.push(`${from + 1}${span.count > 1 ? `–${to}` : ''} ${label}`);
    row.bytes += span.bytes;
  }
  return rows;
}

function owner(manager, leaf, callId, name, params) {
  let found;
  for (let id = manager.getLeafId(); id !== leaf;) {
    const entry = id && manager.getEntry(id);
    if (entry?.type === 'message') {
      const calls = tools(entry.message);
      if (found || !['toolUse', 'stop'].includes(entry.message.stopReason) || calls.length !== 1 ||
          calls[0].name !== name || calls[0].id !== callId) return false;
      const supplied = calls[0].arguments;
      if (name === 'compress') {
        const values = supplied?.summaries;
        if (!Array.isArray(values) || values.length !== params.summaries.length || values.some((text, i) => text !== params.summaries[i])) return false;
      } else if (!validQuery(supplied) || supplied.query !== params.query || (supplied.role ?? undefined) !== (params.role ?? undefined)) return false;
      found = entry.message;
    } else if (entry?.type !== 'custom' || entry.customType === 'pi-dcp-state') return false;
    id = entry.parentId;
  }
  return found;
}

function matchesProbe(manager, pending, last) {
  if (!pending || pending.session !== manager.getSessionId() || last?.role !== 'toolResult' ||
      last.toolName !== 'compress' || last.toolCallId !== pending.callId || last.isError) return false;
  for (let id = manager.getLeafId(); id && id !== pending.leaf;) {
    const entry = manager.getEntry(id);
    if (entry?.type === 'message') {
      return entry.parentId === pending.leaf && entry.message.role === 'toolResult' && entry.message.toolCallId === pending.callId;
    }
    if (entry?.type !== 'custom' || entry.customType === 'pi-dcp-state') return false;
    id = entry.parentId;
  }
  return false;
}

function matchesBoundary(state, value, block, edge) {
  if (typeof value !== 'string') return false;
  if (/^b[1-9]\d*$/u.test(value)) {
    const child = Number(value.slice(1));
    return block.consumedBlockIds.includes(child) && state.prune.messages.blocksById.get(child)?.[edge] === block[edge];
  }
  const match = /^(?:m(\d+)|@m([1-9]\d*)(?::[1-5])?@)$/u.exec(value);
  return !!match && state.messageIds.byIndex.get(block[edge]) === `m${String(Number(match[1] ?? match[2])).padStart(4, '0')}`;
}

function hideStoredCopies(state, history) {
  let result = history.visible;
  for (const block of state.prune.messages.blocksById.values()) {
    if (!block.active && block.deactivatedByBlockId === undefined) continue;
    const id = block.blockId;
    const call = state.toolParameters.get(block.compressToolCallId);
    if (call?.tool !== 'compress') continue;
    const index = history.position(call.assistantIndex);
    const message = result[index];
    if (message?.role !== 'assistant') continue;
    const part = message.content.find(item => item.type === 'toolCall' && item.id === block.compressToolCallId);
    const args = part?.arguments;
    const key = Array.isArray(args?.summaries) ? 'summaries' : block.mode === 'message' ? 'targets' : 'content';
    const summaries = args?.[key];
    if (!Array.isArray(summaries)) continue;
    const slot = summaries.findIndex(item => {
      if (key === 'content' && (!matchesBoundary(state, item?.startId, block, 'startIndex') || !matchesBoundary(state, item?.endId, block, 'endIndex'))) return false;
      if (key === 'targets' && (block.startIndex !== block.endIndex || !matchesBoundary(state, item?.messageId, block, 'startIndex'))) return false;
      const text = key === 'summaries' ? item : item?.summary;
      if (typeof text !== 'string' || !text.trim() || text === stored) return false;
      const start = `[Compressed Block b${id}]\n${text.trim()}`;
      return block.summary === `${start}\n[End Block b${id}]` || block.summary.startsWith(`${start}\n\n---\n`);
    });
    if (slot < 0) continue;
    const shortened = summaries.slice();
    shortened[slot] = key === 'summaries' ? stored : { ...summaries[slot], summary: stored };
    const copy = { ...part, arguments: { ...args, [key]: shortened } };
    if (result === history.visible) result = result.slice();
    result[index] = { ...message, content: message.content.map(item => item === part ? copy : item) };
  }
  return result;
}

function selectionDigest(state, config, history, plan, length, source = history.source) {
  const hash = createHash('sha256').update(JSON.stringify([config.compress, config.turnProtection, config.protectedFilePatterns,
    plan.spans, state.manualMode, state.compressPermission, [...state.prune.tools], history.fold?.key,
    history.fold && [...history.ops.readers()], history.duplicates.map(group => group.indices)]));
  const graph = state.prune.messages;
  for (let i = 0; i < length; i++) {
    const msg = source[i];
    if (!msg) throw new Error(stale);
    const block = graph.blocksById.get(graph.activeByAnchorIndex.get(i));
    if (block) hash.update(JSON.stringify([block.blockId, block.startIndex, block.endIndex, block.summary, block.consumedBlockIds]));
    const hidden = graph.byMessageIndex.get(i)?.activeBlockIds.length || (msg.role === 'toolResult' && state.prune.tools.has(msg.toolCallId));
    hash.update(JSON.stringify([msg.role, msg.role === 'custom' ? null : msg.timestamp, msg.stopReason, msg.toolName, msg.toolCallId,
      msg.isError, msg.customType, msg.source, hidden ? tools(msg).map(part => [part.name, part.id]) : msg.content,
      hidden ? null : [msg.details?.asyncId, msg.details?.runId, msg.details?.sessionId, msg.details?.completionReason, msg.details?.status,
        msg.details?.outcome, Object.keys(msg.details ?? {}), boundaryFacts(msg),
        msg.usage !== undefined && msg.role === 'toolResult', msg.structuredContent !== undefined, msg.nestedCalls !== undefined, state.subAgentResultCache.get(msg.toolCallId)]]));
  }
  return hash.digest('hex');
}

function spanCount(count) {
  return `${count} ${count === 1 ? 'span' : 'spans'}`;
}

function coverage(plan) {
  return `${spanCount(plan.spans.length)}, ${plan.count} ${plan.count === 1 ? 'message' : 'messages'}`;
}

function cleanEcho(text, preview) {
  for (const label of preview.labels) text = text.replaceAll(label, '');
  return text;
}

export function cleanPreviewReply(state, message, manager) {
  const history = projections.get(state);
  const preview = history?.preview;
  if (!preview || message.role !== 'assistant' || history.session !== manager.getSessionId() || history.leaf !== manager.getLeafId()) return;
  const content = message.content.map(part => {
    if (part.type === 'text') {
      const text = cleanEcho(part.text, preview);
      if (text !== part.text) return { ...part, text };
    } else if (part.type === 'toolCall' && part.name === 'compress' && Array.isArray(part.arguments?.summaries)) {
      const old = part.arguments.summaries;
      const summaries = old.map(text => typeof text === 'string' ? cleanEcho(text, preview) : text);
      if (summaries.some((text, i) => text !== old[i])) return { ...part, arguments: { ...part.arguments, summaries } };
    }
    return part;
  });
  if (content.some((part, i) => part !== message.content[i])) return { ...message, content };
}

export function bindProjection(state, manager, result, config, enabled) {
  const history = projections.get(state);
  history.leaf = manager.getLeafId();
  history.visible = result.messages;
  const indices = result.sourceIndices;
  const positions = indices && new Map(indices.map((index, i) => [index, i]));
  history.position = index => positions ? positions.get(index) : index;
  history.visible = result.messages = hideStoredCopies(state, history);
  history.at = index => history.visible[history.position(index)];
  const { pending, stamp } = history;
  history.pending = history.stamp = undefined;
  history.enabled = enabled;
  if (!enabled) return;
  const last = history.visible.at(-1);
  const triggered = last?.role === 'custom' && last.customType === 'dcp-compress-trigger';
  const probed = matchesProbe(manager, pending, last);
  if (!triggered && (state.manualMode || (!probed && !history.urgent))) return;
  const plan = probed ? pending.plan : candidates(state, config, history);
  const { spans } = plan;
  if (!spans.length && !probed && !triggered) return;
  const output = result.messages = history.visible.slice();
  let note = plan.reason;
  const length = history.source.length;
  const digest = spans.length && selectionDigest(state, config, history, plan, length);
  if (probed && (length !== pending.length + 2 || pending.digest !== selectionDigest(state, config, history, plan, pending.length))) {
    note = stale;
  } else if (spans.length) {
    history.offered = length - 1;
    if (probed) history.pending = pending;
    const tag = stamp?.leaf === history.leaf && stamp.digest === digest ? stamp.tag : randomBytes(6).toString('hex');
    history.stamp = { leaf: history.leaf, digest, tag };
    const rows = directory(history, spans, config.compress.mode);
    const header = `[DCP preview ${tag}, not a user request]`;
    const substantial = rows.filter(row => row.bytes >= plan.target);
    const focus = substantial.length && substantial.length < rows.length ? new Set(substantial) : undefined;
    const instructions = `Submit finished work once: ${focus ? `${focus.size} strings for ★ rows only (others kept), or ${rows.length} for all rows` : `${rows.length} strings, one per row`} in order (summary or "" to keep). Gaps protected.` +
      (rows.length === spans.length ? '' : ` For finer control use ${spans.length} slots, one per | separated span; null extends a summary within its row.`) +
      (triggered ? ' Report the outcome, even if all rows are kept.' : ' Then resume the task and reply, even if all rows are kept.');
    const lines = rows.map(row => `${focus?.has(row) ? '★' : '•'} ${row.labels.join(' | ')}`);
    const title = `${header} ${coverage(plan)}. Visible messages (1-based, excluding system):`;
    note = [title, ...lines, instructions].join('\n');
    history.preview = { spans, rows, focus, digest, labels: [note, title, header, instructions, ...lines] };
  }
  output[output.length - 1] = appendNote(last, note);
  return history.preview ? 'preview' : spans.length ? 'stale' : 'empty';
}

function selectionsFor(history, mode, preview, summaries) {
  const groups = [];
  let invalid = 0;
  let current;
  const focused = summaries.length === preview.focus?.size;
  let slot = 0;
  const slots = summaries.length === preview.spans.length ? summaries.map((value, index) => ({ value, index })) : preview.rows.flatMap(row => {
    const index = focused && !preview.focus.has(row) ? -1 : slot++;
    const text = summaries[index] ?? '';
    return row.labels.map((_, i) => ({ value: i && text.trim() ? null : text, index }));
  });
  for (const [i, span] of preview.spans.entries()) {
    const { value, index } = slots[i];
    if (value === null) {
      if (mode !== 'range' || !current || current.last + 1 !== span.first) {
        if (current) groups.pop();
        if (current || summaries[i - 1] !== null) invalid++;
        current = undefined;
        continue;
      }
      current.last = span.last;
      current.visibleBytes += span.bytes;
      current.visibleCount += span.count;
      current.consumed.push(...span.consumed);
      continue;
    }
    const summary = cleanEcho(value, preview).trim();
    current = undefined;
    if (!summary) continue;
    current = { first: span.first, last: span.last, slot: index, summary, visibleBytes: span.bytes, visibleCount: span.count, consumed: span.consumed.slice() };
    groups.push(current);
  }
  const argumentsCopy = summaries.slice();
  let before = 0;
  let after = 0;
  for (const group of groups) {
    before += group.visibleBytes;
    after += Buffer.byteLength(historySummary(group.summary));
    argumentsCopy[group.slot] = stored;
  }
  const recovery = recoveryCost(history, groups);
  return { selected: groups, argumentsCopy, before, after, recovery, invalid };
}

export function prepareCompression(state, config, getMessages, manager, callId, mode, params) {
  const history = projections.get(state);
  const original = getMessages();
  const leaf = manager.getLeafId();
  if (!history?.enabled) return { message: 'No safe projection. Nothing compressed.' };
  if (!Array.isArray(params.summaries) || params.summaries.some(text => text !== null && typeof text !== 'string')) return { message: stale };
  const summaries = params.summaries.slice();
  const check = () => {
    if (history !== projections.get(state) || history.refs !== state.messageIds.byRawId ||
        state.sessionId !== history.session || manager.getSessionId() !== history.session || manager.getLeafId() !== leaf ||
        mode !== config.compress.mode || !original.length || original !== getMessages() || original.length !== history.source.length ||
        !callId || state.toolParameters.has(callId) || history.orphaned.has(callId)) throw new Error(stale);
    const request = owner(manager, history.leaf, callId, 'compress', { summaries });
    if (!request) throw new Error(stale);
    return request;
  };
  const request = check();
  const input = requestInput(request);
  const { preview } = history;
  if (state.manualMode && (!preview || !summaries.length)) return { message: 'Manual mode uses the /dcp:compress preview. Nothing compressed.' };
  if (!summaries.length) {
    if (preview || history.pending || history.lastCheck >= 0 && history.lastWork <= history.lastCheck) return { message: already };
    const plan = candidates(state, config, history);
    if (!plan.spans.length) return { message: plan.reason, empty: true };
    const length = history.source.length;
    history.pending = { callId, leaf, session: history.session, plan, length, digest: selectionDigest(state, config, history, plan, length) };
    return { message: `${inputLabel(input)}Preview: ${coverage(plan)}.` };
  }
  if (!preview || preview.spans.length !== summaries.length && (summaries.includes(null) ||
      preview.rows.length !== summaries.length && preview.focus?.size !== summaries.length)) return { message: 'No matching preview. Nothing compressed.' };
  const { selected, argumentsCopy, before, after, recovery, invalid } = selectionsFor(history, mode, preview, summaries);
  if (invalid && !selected.length) return { message: 'Cannot join across a protected gap or kept span. Nothing compressed.' };
  const kept = summaries.filter(value => value === '').length;
  const skipped = [kept && `${kept} kept`, invalid && `${invalid} invalid join group(s) kept intact`].filter(Boolean).join(', ');
  const count = selected.reduce((n, item) => n + item.visibleCount, 0);
  const { netBytes, receipt } = compressionBytes(count, before, after, recovery, argumentsCopy, selected.length, skipped, input);
  if (!selected.length) return { message: `Nothing compressed: ${skipped || 'no selection'}.` };
  if (netBytes <= 0) return { message: 'Nothing compressed: no net saving after restoring reads and including the call and receipt.' };
  const single = mode === 'message';
  const ref = index => state.messageIds.byIndex.get(index);
  const entries = selected.map(({ first, last, summary, consumed, visibleBytes, visibleCount }) => ({
    ...(single ? { messageId: ref(first) } : { startId: ref(first), endId: ref(last) }),
    summary, consumed: consumed.sort((a, b) => a - b), visibleBytes, visibleCount,
  }));
  return {
    check() {
      check();
      if (history.preview !== preview || !canExtend(state, original, history)) throw new Error(stale);
      const plan = candidates(state, config, history);
      const branch = manager.buildSessionProjection().messages.filter(message => message.role !== 'system');
      const length = original.length;
      if (branch.length !== length + 1 || preview.digest !== selectionDigest(state, config, history, plan, length) ||
          preview.digest !== selectionDigest(state, config, history, plan, length, branch)) throw new Error(stale);
      history.preview = undefined;
    },
    netBytes,
    receipt,
    input,
    provider: request.provider,
    model: request.model,
    responseId: request.responseId,
    params: { topic: 'Earlier completed work', [single ? 'targets' : 'content']: entries },
  };
}

export function prepareRecall(state, config, manager, id, params) {
  const history = projections.get(state);
  const leaf = manager.getLeafId();
  if (!validQuery(params) || !history?.enabled || !id || state.toolParameters.has(id) || history.orphaned.has(id)) return;
  const request = { ...params };
  return () => {
    if (history !== projections.get(state) || !canExtend(state, history.source, history) || manager.getLeafId() !== leaf ||
        manager.getSessionId() !== history.session || !owner(manager, history.leaf, id, 'recall', request)) return;
    return recallText(state, history, manager, config, request);
  };
}
