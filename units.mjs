import { recoveryCost } from './readbacks.mjs';

export const stored = '[History: duplicate of saved summary omitted]';
export const trigger = '/dcp:compress request: one pass over finished rows and a brief report of the result, including when none qualify.';
export function messageBytes(message) {
  const { content } = message;
  if (typeof content === 'string') return Buffer.byteLength(content);
  let bytes = 0;
  for (const part of content ?? []) {
    if (part.type === 'text') bytes += Buffer.byteLength(part.text);
    if (part.type === 'thinking' && typeof part.thinking === 'string') bytes += Buffer.byteLength(part.thinking);
    if (part.type === 'toolCall') bytes += Buffer.byteLength(part.name) + Buffer.byteLength(JSON.stringify(part.arguments ?? {}));
  }
  return bytes;
}

export function historySummary(summary) {
  const body = summary.replace(/^\[Compressed Block (b\d+)\]\n([\s\S]*)\n\[End Block \1\]$/u, '$2');
  return `[Earlier conversation summary, not a new request]\n${body}\n[End of summary]`;
}

export function requestInput(message) {
  if (message?.role !== 'assistant' || !['stop', 'length', 'toolUse'].includes(message.stopReason)) return;
  const usage = message.usage;
  if (!usage || usage.estimated) return;
  const valid = value => Number.isSafeInteger(value) && value >= 0;
  const parts = [usage.input, usage.cacheRead, usage.cacheWrite];
  const input = parts.every(valid) ? usage.input + usage.cacheRead + usage.cacheWrite :
    valid(usage.totalTokens) && valid(usage.output) ? usage.totalTokens - usage.output : undefined;
  if (valid(input) && input > 0) return input;
}

export function inputLabel(before, after) {
  if (!before) return after ? `Input after: ${after} tokens · ` : '';
  if (!after) return `Input: ${before} tokens · `;
  const change = after - before;
  return `Input: ${before} → ${after} tokens (${change > 0 ? '+' : ''}${change}) · `;
}

export function compressionBytes(count, before, after, recovery, summaries, size, skipped = '', input) {
  const call = Buffer.byteLength('compress') + Buffer.byteLength(JSON.stringify({ summaries }));
  const receipt = `${inputLabel(input)}Compressed ${count} ${count === 1 ? 'message' : 'messages'} into ${size} ${size === 1 ? 'summary' : 'summaries'}${skipped ? `; ${skipped}` : ''}.`;
  const netBytes = before - after - recovery - call - Buffer.byteLength(receipt);
  return { netBytes, receipt: netBytes > 0 ? receipt : undefined };
}

export function tools(message) {
  return message?.role === 'assistant' && Array.isArray(message.content) ? message.content.filter(part => part?.type === 'toolCall') : [];
}

export function userInput(message) {
  return message.role === 'user' && !message.customType && ['interactive', 'rpc'].includes(message.source);
}

export function beginsTurn(messages, index) {
  const message = messages[index];
  if (message.role === 'compactionSummary' || message.role === 'branchSummary') return true;
  if (message.role !== 'user' || message.customType || message.source === 'extension') return false;
  let cursor = index - 1;
  while (messages[cursor]?.role === 'custom') cursor--;
  const previous = messages[cursor];
  return !previous || userInput(message) && (previous.role === 'compactionSummary' || previous.role === 'branchSummary' ||
    previous.role === 'assistant' && ['stop', 'aborted', 'error', 'length'].includes(previous.stopReason) && !tools(previous).length);
}

export function conflictIndex(messages, offset = 0, prior) {
  const index = prior ?? { calls: new Set(), replies: new Set(), conflicts: new Set() };
  const record = (set, id) => {
    if (typeof id !== 'string' || !id.trim() || set.has(id)) index.conflicts.add(id);
    set.add(id);
  };
  for (let i = offset; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === 'toolResult') record(index.replies, message.toolCallId);
    for (const call of tools(message)) record(index.calls, call.id);
  }
  return index;
}

export function completedBatch(state, source, conflicts, index, requireSuccess = false) {
  const message = source[index];
  const calls = tools(message);
  return calls.length > 0 && ['toolUse', 'stop'].includes(message.stopReason) && calls.every(part => {
    const call = state.toolParameters.get(part.id);
    const result = source[call?.resultIndex];
    return typeof part.name === 'string' && part.name.trim() && !conflicts.has(part.id) && call?.assistantIndex === index &&
      call.resultIndex > index && call.resultIndex <= index + calls.length && result?.role === 'toolResult' &&
      result.toolCallId === part.id && result.toolName === part.name && result.nestedCalls === undefined && !result.parentToolCallId &&
      (result.isError === false || !requireSuccess && result.isError === true && portableBoundary(result, part));
  });
}

export function brokenLineage(snapshot, blocks) {
  const invalid = new Set();
  for (const raw of snapshot.blocks) {
    const children = blocks.get(raw.blockId)?.consumedBlockIds;
    const consumed = raw.consumedBlockIds ?? [];
    if (!children || !Array.isArray(consumed) || children.length !== consumed.length || children.some(id => id >= raw.blockId)) invalid.add(raw.blockId);
  }
  return invalid;
}

function paired(state, messages, id, conflicts) {
  const call = state.toolParameters.get(id);
  if (!call || conflicts.has(id) || call.resultIndex === undefined || call.resultIndex <= call.assistantIndex) return;
  const assistant = messages[call.assistantIndex];
  const result = messages[call.resultIndex];
  if (!['stop', 'toolUse'].includes(assistant.stopReason) || call.resultIndex > call.assistantIndex + tools(assistant).length ||
      result?.role !== 'toolResult' || result.toolCallId !== id || !call.tool || result.toolName !== call.tool) return;
  return call;
}

function measured(message) {
  return message?.role === 'assistant' && typeof message.responseId === 'string' && !!message.responseId &&
    Number.isFinite(message.timestamp) && Number.isSafeInteger(message.usage?.totalTokens) && message.usage.totalTokens > 0;
}

function supersededBatch(branch, source, i, end, edits, ops) {
  const [batch, user, next] = source.slice(i, i + 3);
  if (end < i + 2 || !measured(batch) || !measured(next) || batch.responseId === next.responseId ||
      user.role !== 'user' || user.customType || (user.source !== undefined && !userInput(user)) ||
      edits.positions.has(i) || edits.positions.has(i + 1) || edits.positions.has(i + 2)) return false;
  const calls = tools(batch);
  const at = branch.findIndex(entry => entry.type === 'message' && entry.message.role === 'assistant' && entry.message.responseId === batch.responseId);
  if (at < 0) return false;
  const original = branch[at].message;
  const parts = tools(original);
  if (!measured(original) || original.timestamp !== batch.timestamp || original.stopReason !== 'toolUse' || parts.length !== calls.length ||
      !parts.every((part, k) => part.id === calls[k].id && part.name === calls[k].name &&
        ['read', 'ls', 'grep', 'find', 'bash'].includes(part.name) && ops.peek(part, 'arguments') && portableBoundary(original, part))) return false;
  let cursor = at + 1;
  const marker = branch[cursor];
  const turn = marker && ops.legacyTurnId?.(marker);
  if (turn) {
    if (branch.some(entry => entry !== marker && ops.legacyTurnId(entry) === turn)) return false;
    cursor++;
  } else if (!userInput(user)) return false;
  const [patch, input, reply] = branch.slice(cursor, cursor + 3);
  if (patch?.type !== 'message' || patch.message.role !== 'system' || !patch.message.sections ||
      !Array.isArray(patch.message.toolsAdded) || !patch.message.toolsAdded.length ||
      input?.type !== 'message' || input.message.role !== 'user' || input.message.customType || input.message.source !== user.source ||
      input.message.timestamp !== user.timestamp || reply?.type !== 'message' || reply.message.responseId !== next.responseId ||
      reply.message.timestamp !== next.timestamp || reply.message.stopReason !== next.stopReason || !measured(reply.message)) return false;
  for (let k = at + 1; k <= cursor + 2; k++) if (branch[k].parentId !== branch[k - 1].id) return false;
  const following = tools(reply.message);
  const visible = tools(next);
  if (following.length !== visible.length || following.some((part, k) => part.id !== visible[k].id || part.name !== visible[k].name)) return false;
  if (!following.length) return next.stopReason === 'stop';
  if (next.stopReason !== 'toolUse' || i + 2 + following.length > end) return false;
  const replies = source.slice(i + 3, i + 3 + following.length);
  return replies.every((result, k) => result.role === 'toolResult' && !edits.positions.has(i + 3 + k) &&
    following.some(part => part.id === result.toolCallId && part.name === result.toolName)) && replies.some(result => result.isError === false);
}

function validateMembers(state, messages, index, block, readOnly, superseded) {
  for (const i of block.directMessageIndices) {
    const message = messages[i];
    const calls = tools(message);
    if (calls.some(call => typeof call.name !== 'string' || !call.name.trim())) return false;
    if (calls.length && calls.every(({ id }) => !index.replies.has(id))) {
      if (!calls.every(({ id }) => !index.conflicts.has(id) && state.toolParameters.get(id)?.assistantIndex === i)) return false;
      if (!['aborted', 'error'].includes(message.stopReason) &&
          !(message.stopReason === 'toolUse' && superseded(i, block.endIndex))) return false;
      readOnly.add(block.blockId);
      continue;
    }
    const ids = message.role === 'toolResult' ? [message.toolCallId] : calls.map(call => call.id);
    for (const id of ids) {
      const pair = paired(state, messages, id, index.conflicts);
      if (!pair || pair.assistantIndex < block.startIndex || pair.resultIndex > block.endIndex) return false;
    }
  }
  return true;
}

export function recoverBlocks(state, messages, index, edits, ops, manager) {
  let branch;
  const superseded = (i, end) => supersededBatch(branch ??= manager.getBranch(), messages, i, end, edits, ops);
  const graph = state.prune.messages;
  const blocks = graph.blocksById;
  const invalid = new Set(ops.broken);
  let toolConflict;
  const stale = new Set();
  const readOnly = new Set();
  const ordered = [...blocks.values()].sort((a, b) => a.blockId - b.blockId);
  for (const block of ordered) {
    const { blockId, startIndex, endIndex, compressToolCallId } = block;
    const owner = paired(state, messages, compressToolCallId, index.conflicts);
    if (!owner || owner.tool !== 'compress' || owner.status !== 'completed' || messages[owner.resultIndex].isError !== false || owner.assistantIndex <= endIndex ||
        startIndex < 0 || block.anchorIndex !== startIndex || !block.summary.trim()) {
      invalid.add(blockId);
      continue;
    }
    if (edits.positions.has(owner.assistantIndex) || edits.positions.has(owner.resultIndex) ||
        edits.changes.some(([i, at]) => startIndex <= i && i <= endIndex && at > owner.assistantIndex)) stale.add(blockId);
    const children = block.consumedBlockIds.map(id => blocks.get(id)).sort((a, b) => a.startIndex - b.startIndex);
    let last = startIndex - 1;
    for (const child of children) {
      if (stale.has(child.blockId)) stale.add(blockId);
      if (readOnly.has(child.blockId)) readOnly.add(blockId);
      if (invalid.has(child.blockId) || child.startIndex <= last || child.endIndex > endIndex ||
          state.toolParameters.get(child.compressToolCallId)?.resultIndex >= owner.assistantIndex) invalid.add(blockId);
      last = child.endIndex;
    }
    if (!stale.has(blockId) && !invalid.has(blockId) && !validateMembers(state, messages, index, block, readOnly, superseded)) {
      invalid.add(blockId);
      toolConflict ??= blockId;
    }
  }
  let rebuild = invalid.size || stale.size;
  for (;;) {
    for (const { activeBlockIds, blockIds } of graph.byMessageIndex.values()) {
      if (activeBlockIds.length <= 1) continue;
      for (const id of blockIds) invalid.add(id);
      rebuild = true;
    }
    if (!rebuild) break;
    const eligible = new Set();
    for (const block of ordered) {
      if (block.consumedBlockIds.some(id => invalid.has(id))) invalid.add(block.blockId);
      if (!invalid.has(block.blockId) && !stale.has(block.blockId)) eligible.add(block.blockId);
    }
    ops.rebuildCompressionState(state, eligible);
    rebuild = false;
  }
  return { invalid, stale, readOnly, toolConflict };
}

export const subagentLaunches = new Set(['subagent', 'subagent_resume', 'subagent_workflow']);
const subagentEndpoints = new Set([...subagentLaunches, 'subagent_wait']);
const subagentManagement = new Set(['subagent_supervisor', 'subagent_agents', 'subagent_models', 'subagent_prefer', 'subagent_status', 'subagent_steer', 'subagent_stop', 'subagent_reply']);
export const subagentTools = new Set([...subagentEndpoints, ...subagentManagement]);

function managementResult(message, call) {
  if (message.role !== 'toolResult') return false;
  if (subagentManagement.has(call?.name) || call?.name === 'subagent_workflow' && call.arguments?.validate === true) return true;
  if (call?.name !== 'subagent') return false;
  const action = call.arguments?.action;
  return !!action && action !== 'resume';
}

function shellExit(details) {
  return details?.completionReason === 'exited' || !details?.completionReason && details?.status === 'exited';
}

function shellMatches(details, args) {
  return !args?.sessionId || args.sessionId === details?.sessionId;
}

function portableBoundary(message, call) {
  if (managementResult(message, call)) return true;
  if (call?.name === 'interactive_shell') return shellMatches(message.details, call.arguments) && shellExit(message.details);
  return message.role !== 'custom' && !subagentEndpoints.has(call?.name) &&
    !call?.arguments?.async && !call?.arguments?.background && !message.details?.asyncId && !message.details?.runId &&
    !message.details?.interrupted && !message.details?.aborted && !message.details?.cancelled &&
    !['pending', 'running', 'aborted', 'cancelled', 'interrupted'].includes(message.details?.status);
}

function safeText(message) {
  return typeof message.content === 'string' ? !!message.content.trim() : Array.isArray(message.content) &&
    message.content.every(part => part?.type === 'text' && typeof part.text === 'string');
}

const terminal = new Set(['completed', 'stopped', 'failed', 'cancelled', 'canceled']);
const isNotice = message => message.role === 'custom' && message.customType === 'subagent-notify';
const childNotice = message => message.role === 'custom' && message.customType === 'subagent-incremental-child-notify';
const shellTransfer = message => message.role === 'custom' && message.customType === 'interactive-shell-transfer';

function completedShellSteps(state, history) {
  const pending = new Map();
  const closed = new Set();
  for (let i = 0; i < history.protectedAt; i++) {
    const message = history.source[i];
    const transfer = shellTransfer(message);
    if (!transfer && !(message.role === 'toolResult' && message.toolName === 'interactive_shell')) continue;
    if (history.edited.has(i)) continue;
    const details = history.ops.peek(message, 'details');
    const id = details?.sessionId;
    if (!id) continue;
    if (!transfer) {
      const pair = paired(state, history.source, message.toolCallId, history.conflicts);
      if (!pair || history.edited.has(pair.assistantIndex) || !shellMatches(details, pair.parameters)) continue;
      if (message.isError && !shellExit(details)) continue;
      if (details.completionReason && !shellExit(details)) continue;
      if (!pair.parameters?.sessionId || !pending.has(id)) pending.set(id, []);
      pending.get(id).push(i);
    }
    if (shellExit(details)) {
      for (const step of pending.get(id) ?? []) closed.add(step);
      if (transfer) closed.add(i);
      pending.delete(id);
    }
  }
  return closed;
}

export function boundaryFacts(message) {
  const runs = isNotice(message) ? message.details?.runs :
    message.role === 'toolResult' && subagentEndpoints.has(message.toolName) ? message.details?.completions : undefined;
  if (!Array.isArray(runs)) return runs;
  return runs.map(run => ({ runId: run?.runId, status: run?.status,
    partial: !!(run?.resumeNotice || run?.partial || run?.outputPartial || run?.paused) || [run?.childRuns, run?.childOutputs].some(children => children !== undefined &&
      (!Array.isArray(children) || children.some(child => !terminal.has(child?.status)))) }));
}

export function boundary(message, call, open, completed = boundaryFacts(message) ?? []) {
  if (managementResult(message, call)) return true;
  if (childNotice(message)) return terminal.has(message.details?.outcome);
  if (!Array.isArray(completed)) return false;
  if (subagentLaunches.has(call?.name)) {
    const details = message.details;
    if (message.isError || ['aborted', 'cancelled', 'canceled', 'failed', 'error', 'paused', 'partial'].includes(details?.status) || details?.isError || details?.interrupted || details?.partial) return false;
    if (details?.asyncId) {
      const run = details.mode === 'workflow' && details.runId ? details.runId : details.asyncId;
      if (typeof run !== 'string' || !run.trim() || open.has(run)) return false;
      open.add(run);
    } else if (call.arguments?.async === true || (!details?.results?.length && !completed.length) ||
        (details?.results !== undefined && (!Array.isArray(details.results) || details.results.some(result => result?.exitCode !== 0)))) return false;
  } else if (call?.name !== 'subagent_wait' && !isNotice(message)) return portableBoundary(message, call);
  else if (!completed.length) return false;
  for (const run of completed) {
    if (!terminal.has(run.status) || run.partial || !open.delete(run.runId)) return false;
  }
  return true;
}

function dependencies(runs, unit, message, call) {
  if (managementResult(message, call)) return true;
  const completions = boundaryFacts(message) ?? [];
  if (!Array.isArray(completions)) return false;
  const open = new Set(completions.map(run => run?.runId));
  const valid = boundary(message, call, open, completions);
  let paired = valid;
  for (const run of completions) {
    const id = run?.runId;
    if (!id || !runs.has(id)) {
      paired = false;
      if (id) runs.set(id, { start: unit, ends: [] });
      continue;
    }
    const prior = runs.get(id);
    prior.ends.push(unit);
    if (!valid) prior.start.safe = false;
  }
  if (!valid) return false;
  for (const id of open) {
    if (runs.has(id)) {
      runs.get(id).start.safe = false;
      runs.get(id).duplicate = true;
      paired = false;
    } else runs.set(id, { start: unit, ends: [] });
  }
  return paired;
}

function connect(runs) {
  const edges = [];
  for (const { start, ends, duplicate } of runs.values()) {
    if (duplicate || ends.length !== 1 || ends[0].first <= start.last) {
      for (const unit of [start, ...ends]) unit.safe = false;
    } else if (!start.archived && !ends[0].archived && ends[0].index === start.index + 1) {
      edges.push([start, ends[0]]);
    }
  }
  for (const [start, end] of edges) if (!start.safe) end.safe = false;
  for (const [start, end] of edges.reverse()) {
    if (!end.safe) start.safe = false;
    else if (start.safe) start.through = end.index;
  }
}

function archivedEndpoints(state, history, block, runs) {
  for (const i of block.effectiveMessageIndices) {
    const message = history.source[i];
    if (!isNotice(message) && !(message.role === 'toolResult' && subagentEndpoints.has(message.toolName))) continue;
    const details = history.ops.peek(message, 'details');
    if (history.edited.has(i) || !details) continue;
    const field = isNotice(message) ? 'runs' : 'completions';
    if (Object.hasOwn(details, field) && !history.ops.peek(details, field)) continue;
    let part;
    if (message.role === 'toolResult') {
      const pair = paired(state, history.source, message.toolCallId, history.conflicts);
      if (!pair || pair.resultIndex !== i || message.isError || history.edited.has(pair.assistantIndex)) continue;
      part = tools(history.source[pair.assistantIndex]).find(call => call.id === message.toolCallId);
      if (!part || !history.ops.peek(part, 'arguments')) continue;
    }
    dependencies(runs, { first: i, last: i, archived: true }, message, part);
  }
}

function safeUnits(state, config, history) {
  const { source, starts, conflicts, ops, lastWork, protectedAt } = history;
  const graph = state.prune.messages;
  const units = [];
  const runs = new Map();
  const active = starts.at(-1);
  const single = config.compress.mode === 'message';
  const real = new Set(starts);
  const closedShell = completedShellSteps(state, history);
  for (let i = 0; i < source.length && i < protectedAt; i++) {
    const message = source[i];
    const index = units.length;
    const unit = { first: i, last: i, index, through: index, safe: false };
    units.push(unit);
    const block = graph.blocksById.get(graph.activeByAnchorIndex.get(i));
    if (block?.active) {
      unit.last = block.endIndex;
      unit.block = block.blockId;
      if (!history.recovery.readOnly.has(unit.block)) archivedEndpoints(state, history, block, runs);
      unit.safe = !history.recovery.readOnly.has(unit.block) && unit.last < protectedAt && (!single || i === unit.last) && !/\n---\n\[(?:Protected |Sub-Agent Results:)/u.test(block.summary) &&
        !block.effectiveMessageIndices.some(j => graph.byMessageIndex.get(j).blockIds.some(id => graph.blocksById.get(id).deactivatedByUser) ||
          (source[j].role === 'user' && (config.compress.protectUserMessages || config.compress.protectTags)) ||
          (source[j].role === 'toolResult' && (source[j].nestedCalls !== undefined || state.subAgentResultCache.has(source[j].toolCallId) || ops.protectedCall(config, state.toolParameters.get(source[j].toolCallId)))));
      i = unit.last;
      continue;
    }
    if (history.edited.has(i) || graph.byMessageIndex.get(i)?.blockIds.length || active === undefined || i < starts[0]) continue;
    if (message.role === 'user') {
      unit.user = real.has(i);
      unit.safe = unit.user && userInput(message) && i < active && !config.compress.protectUserMessages && safeText(message) &&
        (!config.compress.protectTags || !/<protect>/iu.test(typeof message.content === 'string' ? message.content : message.content.map(part => part.text).join('')));
      continue;
    }
    if (message.role === 'custom') {
      unit.safe = safeText(message) && (closedShell.has(i) || dependencies(runs, unit, message));
      continue;
    }
    if (message.role !== 'assistant' || !Array.isArray(message.content) || !['stop', 'toolUse'].includes(message.stopReason) ||
        message.content.some(part => !['text', 'toolCall', 'thinking'].includes(part?.type) || part.type === 'text' && typeof part.text !== 'string')) continue;
    const calls = tools(message);
    const live = i >= active && i === lastWork;
    if (!calls.length) {
      unit.safe = !live && message.stopReason === 'stop' && message.content.some(part => part.type === 'text' && part.text?.trim());
      continue;
    }
    if (i + calls.length >= protectedAt || !completedBatch(state, source, conflicts, i)) continue;
    unit.safe = !live;
    for (const part of calls) {
      const call = state.toolParameters.get(part.id);
      const result = source[call.resultIndex];
      if (history.edited.has(call.resultIndex) || !safeText(result) ||
          state.prune.tools.has(part.id) || state.subAgentResultCache.has(part.id) || ops.protectedCall(config, call) ||
          (i >= active && ['compress', 'recall'].includes(part.name)) ||
          !(closedShell.has(call.resultIndex) || dependencies(runs, unit, result, part))) unit.safe = false;
    }
    if (unit.safe) {
      unit.last += calls.length;
      i = unit.last;
    }
  }
  connect(runs);
  let finished = real.has(protectedAt) && source[protectedAt - 1]?.stopReason === 'stop';
  for (let i = units.length - 1; i >= 0; i--) {
    const unit = units[i];
    if (unit.user) {
      unit.safe &&= finished;
      finished = source[unit.first - 1]?.stopReason === 'stop';
    } else if (!unit.safe) finished = false;
  }
  return units;
}

function join(a, b) {
  a.last = b.last;
  a.bytes += b.bytes;
  a.count += b.count;
  a.consumed.push(...b.consumed);
}

export function candidates(state, config, history) {
  const units = safeUnits(state, config, history);
  const wrapper = Buffer.byteLength(historySummary(''));
  const marginal = wrapper + Buffer.byteLength(`,${JSON.stringify(stored)}`);
  const single = config.compress.mode === 'message';
  const runs = [];
  for (let i = 0; i < units.length; i++) {
    const first = units[i];
    if (!first.safe || single && (first.first !== first.last || first.through !== i || history.source[first.first].role === 'custom')) continue;
    const span = { first: first.first, last: first.last, user: !!first.user, bytes: 0, count: 0, consumed: [] };
    let through = first.through;
    for (let k = i; k <= through; k++) {
      const unit = units[k];
      through = Math.max(through, unit.through);
      span.last = unit.last;
      if (unit.block) span.consumed.push(unit.block);
      for (let j = unit.first; j <= unit.last; j++) {
        const projected = history.at(j);
        if (!projected) continue;
        span.bytes += messageBytes(projected);
        span.count++;
      }
    }
    i = through;
    if (span.user && span.bytes <= marginal) continue;
    let run = runs.at(-1);
    const prior = run?.at(-1);
    if (single || prior?.last !== span.first - 1) runs.push(run = []);
    const joinsSmall = run.length && !span.user && !prior.user && !prior.consumed.length && !span.consumed.length &&
      span.bytes <= marginal && (span.count === 1 || prior.bytes <= marginal);
    if (joinsSmall) join(prior, span);
    else run.push(span);
  }
  const spans = [];
  let total = 0;
  const eligible = runs.filter(run => {
    const bytes = run.reduce((sum, span) => sum + span.bytes, 0);
    if (bytes <= marginal) return false;
    total += bytes;
    return true;
  });
  const target = Math.sqrt(total * marginal);
  for (const run of eligible) {
    let prior;
    for (const span of run) {
      if (prior && !prior.user && !span.user && !prior.consumed.length && !span.consumed.length &&
          prior.bytes < target && span.bytes < target && history.source[prior.last]?.stopReason !== 'stop') {
        join(prior, span);
      } else {
        spans.push(span);
        prior = span;
      }
    }
  }
  const recovery = recoveryCost(history, spans);
  const count = spans.reduce((sum, span) => sum + span.count, 0);
  const { netBytes: room } = compressionBytes(count, total, wrapper * eligible.length, recovery, eligible.map(() => stored), eligible.length);
  const reason = !runs.length ? 'No closed steps available.' : !eligible.length ? 'No saving: summary wrappers would exceed the available text.' :
    'No net saving after restoring reads and including the call and receipt.';
  return { spans: room > 0 ? spans : [], reason, count, target, total };
}
