import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { beginsTurn, candidates, completedBatch, compressionBytes, conflictIndex, historySummary, inputLabel, recoverBlocks, requestInput, stored, subagentTools, tools } from './units.mjs';
import { foldReads, recallText, recoveryCost, validQuery } from './readbacks.mjs';

const projections = new WeakMap();
const changed = 'Compression call is not on the projected branch.';

export { historySummary };

export function cleanReceipt(text) {
  text = text.replace(/ Stop(?: if no directory follows|; do not retry)?\.$/u, '');
  if (text === 'Manual mode: wait for /dcp:compress.') return 'Manual mode. Nothing compressed.';
  if (/^Input(?: after)?: \d+(?: → \d+ tokens \([+-]?\d+\)| tokens) · (?:Compressed |Nothing compressed|Preview: )/u.test(text)) return text;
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
  let lastCheck = reuse ? previous.lastCheck : -1;
  for (let i = reuse ? offset : 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === 'toolResult' && !state.toolParameters.has(message.toolCallId)) orphaned.add(message.toolCallId);
    if (beginsTurn(messages, i)) {
      starts.push(i);
      lastCheck = -1;
    }
    if (message.customType === 'dcp-compress-trigger' || tools(message).some(call => call.name === 'compress')) lastCheck = i;
  }
  const turnRef = state.messageIds.byIndex.get(starts.at(-1));
  const sameTurn = previous && previous.session === state.sessionId && previous.turnRef === turnRef && previous.edited === edited;
  const repeated = sameTurn && messages.length === previous.source.length && manager.getLeafId() === previous.leaf;
  const history = {
    recovery, edits, edited,
    session: state.sessionId, source: messages.slice(), counters, orphaned, starts, ops, lastCheck,
    protectedAt: config.turnProtection ? starts[Math.max(0, starts.length - config.turnProtection)] ?? 0 : messages.length,
    successful: index => completedBatch(state, messages, conflicts.conflicts, index, true),
    fold: reuse ? previous.fold : undefined,
    turnRef, offered: sameTurn ? previous.offered : undefined,
    preview: previous?.preview, pending: previous?.pending,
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
      if (message.role === 'toolResult') {
        if (j === from) add('result');
        continue;
      }
      if (message.role === 'custom') add(notices.get(message.customType) ?? 'notice');
      else if (message.role !== 'assistant') add(message.role);
      else {
        const calls = tools(message);
        if (!calls.length) add('reply');
        for (const call of calls) add(knownTools.has(call.name) ? call.name : 'tool');
      }
    }
    const label = [...counts].map(([key, n]) => n > 1 ? `${key}×${n}` : key).join('+');
    const gap = i > 0 && spans[i - 1].last !== span.first - 1;
    if (!i || mode !== 'range' || gap || history.visible[from].role === 'user' || history.visible[from - 1]?.role === 'user') {
      rows.push({ start: i + 1, gap, labels: [] });
    }
    rows.at(-1).labels.push(`${i + 1} ${label}${span.unpaired.length ? ' (unpaired)' : ''}`);
  }
  return rows;
}

function owner(manager, leaf, callId, name, params) {
  let found;
  for (let id = manager.getLeafId(); id !== leaf;) {
    const entry = id && manager.getEntry(id);
    if (entry?.type === 'message') {
      const calls = tools(entry.message);
      if (name === 'compress') {
        for (const call of calls) {
          if (call.id !== callId) continue;
          if (found || call.name !== name || !Array.isArray(call.arguments?.summaries)) return false;
          found = { request: entry.message, supplied: call.arguments };
        }
      } else {
        if (found || !['toolUse', 'stop'].includes(entry.message.stopReason) || calls.length !== 1 ||
            calls[0].name !== name || calls[0].id !== callId) return false;
        const supplied = calls[0].arguments;
        if (!validQuery(supplied) || supplied.query !== params.query || (supplied.role ?? undefined) !== (params.role ?? undefined)) return false;
        found = entry.message;
      }
    } else if (!entry || entry.type === 'compaction' || name !== 'compress' && (entry.type !== 'custom' || entry.customType === 'pi-dcp-state')) return false;
    id = entry.parentId;
  }
  return found;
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
    const meta = key === 'summaries' && history.source[call.resultIndex]?.details?.dcpCompression;
    const range = Array.isArray(meta?.blockIds) && meta.ranges?.[meta.blockIds.indexOf(id)];
    const matches = slot => {
      const item = summaries[slot];
      if (key === 'content' && (!matchesBoundary(state, item?.startId, block, 'startIndex') || !matchesBoundary(state, item?.endId, block, 'endIndex'))) return false;
      if (key === 'targets' && (block.startIndex !== block.endIndex || !matchesBoundary(state, item?.messageId, block, 'startIndex'))) return false;
      const direct = key === 'summaries' && typeof item === 'string';
      if (key === 'summaries' && !direct && (!range || !item || item.from !== range.from || item.to !== range.to)) return false;
      const text = direct ? item : item?.summary;
      if (typeof text !== 'string' || !text.trim() || text === stored) return false;
      const start = `[Compressed Block b${id}]\n${text.trim()}`;
      return block.summary === `${start}\n[End Block b${id}]` || block.summary.startsWith(`${start}\n\n---\n`);
    };
    const slot = range ? range.slot : summaries.findIndex((_, i) => matches(i));
    if (!Number.isSafeInteger(slot) || slot < 0 || slot >= summaries.length || range && !matches(slot)) continue;
    const shortened = summaries.slice();
    const item = shortened[slot];
    shortened[slot] = typeof item === 'string' ? stored : key === 'summaries' ?
      { from: item.from, to: item.to, summary: stored } : { ...item, summary: stored };
    const copy = { ...part, arguments: { ...args, [key]: shortened } };
    if (result === history.visible) result = result.slice();
    result[index] = { ...message, content: message.content.map(item => item === part ? copy : item) };
  }
  return result;
}

function branchView(manager) {
  const ids = [];
  const messages = [];
  for (const { sourceEntry, messages: items } of manager.buildSessionProjection().entries) {
    for (const message of items) if (message.role !== 'system') {
      ids.push(sourceEntry.id);
      messages.push(message);
    }
  }
  return { ids, messages };
}

function digest(state, span, ids, source) {
  const hash = createHash('sha256');
  const graph = state.prune.messages;
  for (let i = span.first; i <= span.last; i++) {
    const msg = source[i];
    if (!msg || !ids[i]) return;
    const block = graph.blocksById.get(graph.activeByAnchorIndex.get(i));
    if (block) {
      hash.update(JSON.stringify([ids[i], block.blockId, block.summary, ids[block.endIndex]]));
      i = block.endIndex;
    } else {
      hash.update(JSON.stringify([ids[i], msg.role, msg.customType, msg.stopReason, msg.toolName, msg.toolCallId,
        msg.isError, msg.content, msg.summary]));
    }
  }
  return hash.digest('base64url');
}

function capture(state, config, history, manager, limit, manual = false) {
  const plan = candidates(state, config, history, limit);
  const rows = directory(history, plan.spans, config.compress.mode);
  const { ids } = branchView(manager);
  const mapping = plan.spans.map(span => [ids[span.first], digest(state, span, ids, history.source)]);
  return { ...plan, rows, sizes: rows.map(row => row.labels.length), mapping, manual, labels: [], session: history.session, leaf: history.leaf };
}

const directoryKey = 'pi-spantrail-directory';
const coordinates = plan => ({ mapping: plan.mapping, sizes: plan.sizes, manual: plan.manual });

function recoverPreview(state, config, history, manager) {
  for (let id = history.leaf; id;) {
    const entry = manager.getEntry(id);
    if (!entry || entry.type === 'compaction') break;
    id = entry.parentId;
    if (entry.type === 'custom_message' && entry.customType === 'dcp-compress-trigger') {
      const limit = history.source.findLastIndex(msg => msg.customType === entry.customType);
      if (limit >= 0) return capture(state, config, history, manager, limit, true);
    }
    let saved;
    if (entry.type === 'custom' && entry.customType === directoryKey) saved = entry.data;
    else if (entry.type === 'message') {
      const msg = entry.message;
      if (msg.role !== 'toolResult' || msg.toolName !== 'compress' || msg.isError) continue;
      if (msg.details?.dcpCompression) break;
      const call = state.toolParameters.get(msg.toolCallId);
      if (call?.tool !== 'compress' || history.conflicts.has(msg.toolCallId)) continue;
      saved = msg.details?.dcpPreview;
      if (!saved && /Preview: \d+ spans?/u.test(msg.content?.[0]?.text)) return capture(state, config, history, manager, call.assistantIndex);
    }
    if (Array.isArray(saved?.mapping) && saved.mapping.every(item => Array.isArray(item) && item.length === 2) &&
        Array.isArray(saved.sizes) && saved.sizes.every(n => Number.isSafeInteger(n) && n > 0) &&
        saved.sizes.reduce((sum, n) => sum + n, 0) === saved.mapping.length) {
      return { ...saved, labels: [], session: history.session, leaf: entry.id };
    }
  }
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
      const summaries = old.map(item => {
        if (typeof item === 'string') return cleanEcho(item, preview);
        if (typeof item?.summary !== 'string') return item;
        const summary = cleanEcho(item.summary, preview);
        return summary === item.summary ? item : { ...item, summary };
      });
      if (summaries.some((item, i) => item !== old[i])) return { ...part, arguments: { ...part.arguments, summaries } };
    }
    return part;
  });
  if (content.some((part, i) => part !== message.content[i])) return { ...message, content };
}

export function bindProjection(state, manager, result, config, enabled, offer = true) {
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
  if (!enabled || !offer) return;
  const last = history.visible.at(-1);
  const triggered = last?.role === 'custom' && last.customType === 'dcp-compress-trigger';
  const probed = pending && history.source.some(message => message.role === 'toolResult' && message.toolName === 'compress' &&
    message.toolCallId === pending.callId && !message.isError);
  if (!triggered && !probed && !stamp && (state.manualMode || !history.urgent)) return;
  const plan = probed ? pending.plan : stamp ? history.preview : capture(state, config, history, manager, history.source.length - Number(triggered), triggered);
  if (!plan) return;
  const { spans, rows } = plan;
  if (!spans.length && !triggered && !probed) return;
  history.preview = plan;
  const output = result.messages = history.visible.slice();
  let note = plan.reason;
  if (spans.length) {
    if (!probed && !stamp && manager.getEntry(history.leaf)?.customType !== directoryKey) {
      history.ops.saveDirectory(directoryKey, coordinates(plan));
      history.leaf = manager.getLeafId();
    }
    history.offered = history.source.length - 1;
    const tag = history.stamp = stamp ?? randomBytes(6).toString('hex');
    const header = `[DCP preview ${tag}, not a user request]`;
    const instructions = 'Use this complete directory directly. Submit all finished ranges together in compress({summaries:[{from:1,to:1,summary:"…"}]}). ' +
      (config.compress.mode === 'message' ? 'Use one span per summary (from = to).' :
        'Copy inclusive span IDs: one span (from = to), part of a line or several lines per summary. Do not cross a gap.') +
      ' Omit anything to keep. Unpaired calls do not imply success. ' +
      (plan.manual ? 'After submitting or skipping, briefly report what was compressed, retained and pending, then end this manual request.' :
        'After submitting or skipping, resume the original task and reply.');
    const lines = rows.flatMap(({ start, gap, labels }) => [
      ...(gap ? ['— gap —'] : []), `• ${labels.length > 1 ? `${start}–${start + labels.length - 1}: ` : ''}${labels.join(' | ')}`,
    ]);
    const title = `${header} ${coverage(plan)}. Span IDs in history order:`;
    note = [title, ...lines, instructions].join('\n');
    plan.labels = [note, title, header, instructions, ...lines];
  }
  output[output.length - 1] = appendNote(last, note);
  return spans.length ? 'preview' : 'empty';
}

function previewFor(state, config, history, manager) {
  return history.preview ?? history.pending?.plan ?? recoverPreview(state, config, history, manager) ?? capture(state, config, history, manager);
}

export function legacySummaries(values) {
  return Array.isArray(values) && values.length > 0 && values.every(value => value === null || typeof value === 'string');
}

function rangesFor(values, sizes) {
  if (!legacySummaries(values)) return values.map((entry, slot) => ({ ...entry, slot }));
  const rows = values.length <= sizes.length;
  const ranges = [];
  let cursor = 1;
  for (const [slot, summary] of values.entries()) {
    const from = cursor;
    cursor += rows ? sizes[slot] : 1;
    const previous = ranges.at(-1);
    if (summary === null && previous?.to === from - 1) previous.to = cursor - 1;
    else if (summary?.trim()) ranges.push({ from, to: cursor - 1, summary, slot });
  }
  return ranges;
}

export function prepareLegacy(state, config, manager, args) {
  const history = projections.get(state);
  const sizes = history?.enabled ? previewFor(state, config, history, manager).sizes : [];
  const summaries = rangesFor(args.summaries, sizes).map(({ from, to, summary }) => ({ from, to, summary }));
  return { ...args, summaries };
}

function resolveRange(range, preview, current, state, history, ids, messages) {
  const group = { ...range, visibleBytes: 0, visibleCount: 0, consumed: [], unpaired: [] };
  for (let i = range.from - 1; i < range.to; i++) {
    const [key, hash] = preview.mapping[i];
    const span = current.get(key);
    if (!span || !hash || group.last !== undefined && group.last + 1 !== span.first ||
        hash !== digest(state, span, ids, history.source) || hash !== digest(state, span, ids, messages)) return;
    group.first ??= span.first;
    group.last = span.last;
    group.visibleBytes += span.bytes;
    group.visibleCount += span.count;
    group.consumed.push(...span.consumed);
    group.unpaired.push(...span.unpaired);
  }
  return group;
}

const interval = ({ from, to }) => from === to ? String(from) : `${from}–${to}`;

function selectionsFor(state, config, history, manager, preview, summaries) {
  const { ids, messages } = branchView(manager);
  const current = new Map(candidates(state, config, history).spans.map(span => [ids[span.first], span]));
  const total = preview.mapping.length;
  const selected = [];
  const invalid = [];
  const stale = [];
  const ranges = rangesFor(summaries, preview.sizes).filter(range => {
    const { from, to } = range;
    range.summary = cleanEcho(range.summary, preview).trim();
    if (!range.summary) return false;
    if (Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 1 && from <= to && to <= total) return true;
    invalid.push(range);
    return false;
  }).sort((a, b) => a.from - b.from);
  const kept = [];
  let cursor = 1;
  const argumentsCopy = summaries.slice();
  let before = 0;
  let after = 0;
  let covered = 0;
  for (const [i, range] of ranges.entries()) {
    const { from, to, slot } = range;
    if (from > cursor) kept.push({ from: cursor, to: from - 1 });
    const overlap = from < cursor || ranges[i + 1]?.from <= to;
    cursor = Math.max(cursor, to + 1);
    if (overlap || config.compress.mode !== 'range' && from !== to) {
      invalid.push(range);
      continue;
    }
    const group = resolveRange(range, preview, current, state, history, ids, messages);
    if (!group) {
      stale.push(range);
      continue;
    }
    selected.push(group);
    covered += to - from + 1;
    before += group.visibleBytes;
    after += Buffer.byteLength(historySummary(group.summary));
    argumentsCopy[slot] = typeof summaries[slot] === 'string' ? stored : { ...summaries[slot], summary: stored };
  }
  if (cursor <= total) kept.push({ from: cursor, to: total });
  const report = [`${covered}/${total} spans${covered ? ` (${selected.map(interval).join(', ')})` : ''}`,
    kept.length ? `unselected, kept: ${kept.map(interval).join(', ')}` : 'none unselected',
    stale.length && `not applied (changed or noncontiguous; needs new selection): ${stale.map(interval).join(', ')}`,
    invalid.length && `not applied (invalid or overlapping): ${invalid.map(interval).join(', ')}`,
    preview.manual && 'manual request complete'].filter(Boolean).join('; ');
  const recovery = recoveryCost(history, selected);
  return { selected, argumentsCopy, before, after, recovery, report };
}

export function prepareCompression(state, config, manager, callId, mode, params, approved) {
  const history = projections.get(state);
  if (!history?.enabled) return { message: 'No history projection available.' };
  if (history.session !== manager.getSessionId() || state.sessionId !== history.session || mode !== config.compress.mode ||
      !callId || state.toolParameters.has(callId) || history.orphaned.has(callId)) throw new Error(changed);
  const { request, supplied } = owner(manager, history.leaf, callId, 'compress', params) || {};
  if (!request || !isDeepStrictEqual(supplied, params) &&
      !(legacySummaries(supplied.summaries) && isDeepStrictEqual(prepareLegacy(state, config, manager, supplied), params))) throw new Error(changed);
  const { summaries } = supplied;
  const input = requestInput(request);
  if (!summaries.length) {
    if (state.manualMode) return { message: 'Manual mode uses /dcp:compress.' };
    const plan = history.stamp && history.preview || capture(state, config, history, manager);
    if (!plan.spans.length) return { message: `${inputLabel(input)}Preview: 0 spans. ${plan.reason}`, empty: true };
    history.pending = { callId, plan };
    const dcpPreview = coordinates(plan);
    return { message: `${inputLabel(input)}Preview: ${coverage(plan)}.`, details: { dcpPreview } };
  }
  const preview = approved?.preview ?? previewFor(state, config, history, manager);
  if (state.manualMode && !preview.manual) return { message: 'Manual mode uses /dcp:compress.' };
  if (preview.session !== history.session || !manager.getBranch().some(entry => entry.id === preview.leaf)) throw new Error(changed);
  const { selected, argumentsCopy, before, after, recovery, report } = selectionsFor(state, config, history, manager, preview, summaries);
  if (approved && selected.some(item => !approved.ranges.some(range => range.slot === item.slot && range.from === item.from && range.to === item.to))) throw new Error(changed);
  if (!selected.length) return { message: `${inputLabel(input)}Nothing compressed: ${report}.` };
  const count = selected.reduce((n, item) => n + item.visibleCount, 0);
  const { netBytes, receipt } = compressionBytes(count, before, after, recovery, argumentsCopy, selected.length, report, input);
  const single = mode === 'message';
  const ref = index => state.messageIds.byIndex.get(index);
  const entries = selected.map(({ first, last, summary, consumed, visibleBytes, visibleCount }) => ({
    ...(single ? { messageId: ref(first) } : { startId: ref(first), endId: ref(last) }),
    summary, consumed: consumed.sort((a, b) => a - b), visibleBytes, visibleCount,
  }));
  return {
    preview, ranges: selected.map(({ slot, from, to }) => ({ slot, from, to })), unpaired: selected.flatMap(item => item.unpaired),
    commit() { history.preview = history.pending = history.stamp = undefined; },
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
