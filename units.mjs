export const stored = '[History: duplicate of saved summary omitted]';
export const trigger = '/dcp:compress request: summarize selected history and briefly report the result.';
export function messageBytes(message) {
  const { content } = message;
  if (typeof content === 'string') return Buffer.byteLength(content);
  if (!Array.isArray(content)) return typeof message.summary === 'string' ? Buffer.byteLength(message.summary) : 0;
  let bytes = 0;
  for (const part of content) {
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
  return { netBytes: before - after - recovery - call - Buffer.byteLength(receipt), receipt };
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
  const result = messages[call.resultIndex];
  if (result?.role !== 'toolResult' || result.toolCallId !== id || !call.tool || result.toolName !== call.tool) return;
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

function validateMembers(state, messages, index, block, readOnly, owner, superseded) {
  for (const i of block.directMessageIndices) {
    const message = messages[i];
    const ids = message.role === 'toolResult' ? [message.toolCallId] : tools(message).map(call => call.id);
    for (const id of ids) {
      if (index.conflicts.has(id)) return false;
      if (!index.replies.has(id) || !index.calls.has(id)) {
        if (!['aborted', 'error'].includes(message.stopReason) && !messages[owner.resultIndex].details?.dcpCompression?.unpaired?.includes(id) &&
            !(message.stopReason === 'toolUse' && superseded(i, block.endIndex))) return false;
        readOnly.add(block.blockId);
        continue;
      }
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
    if (!stale.has(blockId) && !invalid.has(blockId) && !validateMembers(state, messages, index, block, readOnly, owner, superseded)) {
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

function portableBoundary(message, call) {
  if (managementResult(message, call)) return true;
  if (call?.name === 'interactive_shell') return (!call.arguments?.sessionId || call.arguments.sessionId === message.details?.sessionId) &&
    (message.details?.completionReason === 'exited' || !message.details?.completionReason && message.details?.status === 'exited');
  return message.role !== 'custom' && !subagentEndpoints.has(call?.name) &&
    !call?.arguments?.async && !call?.arguments?.background && !message.details?.asyncId && !message.details?.runId &&
    !message.details?.interrupted && !message.details?.aborted && !message.details?.cancelled &&
    !['pending', 'running', 'aborted', 'cancelled', 'interrupted'].includes(message.details?.status);
}

const terminal = new Set(['completed', 'stopped', 'failed', 'cancelled', 'canceled']);
const isNotice = message => message.role === 'custom' && message.customType === 'subagent-notify';
const childNotice = message => message.role === 'custom' && message.customType === 'subagent-incremental-child-notify';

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

export function candidates(state, config, history, limit = history.source.length) {
  const { source, conflicts, ops } = history;
  const graph = state.prune.messages;
  const spans = [];
  const single = config.compress.mode === 'message';
  const end = Math.min(history.protectedAt, limit);
  let count = 0;
  for (let first = 0; first < end;) {
    let last = first;
    let bytes = 0;
    let visible = 0;
    let available = true;
    const consumed = [];
    const unpaired = [];
    for (let i = first; i <= last && i < end; i++) {
      const block = graph.blocksById.get(graph.activeByAnchorIndex.get(i));
      const message = source[i];
      const item = history.at(i);
      if (item) {
        bytes += messageBytes(item);
        visible++;
      }
      if (block?.active) {
        consumed.push(block.blockId);
        last = Math.max(last, block.endIndex);
        i = block.endIndex;
        continue;
      }
      if (message.role === 'user' && (config.compress.protectUserMessages || config.compress.protectTags &&
          /<protect>/iu.test(typeof message.content === 'string' ? message.content : message.content.map(part => part.text).join('')))) available = false;
      for (const part of tools(message)) {
        const call = state.toolParameters.get(part.id);
        if (conflicts.has(part.id) || !call || ops.protectedCall(config, call)) available = false;
        else if (call.resultIndex === undefined) unpaired.push(part.id);
        else {
          last = Math.max(last, call.resultIndex);
          if (call.resultIndex <= i || source[call.resultIndex]?.toolName !== part.name) available = false;
        }
      }
      if (message.role === 'toolResult') {
        const call = state.toolParameters.get(message.toolCallId);
        if (conflicts.has(message.toolCallId) || call && (call.assistantIndex < first || call.resultIndex !== i)) available = false;
        if (!call) unpaired.push(message.toolCallId);
      }
    }
    if (available && last < end && visible && (!single || first === last)) {
      spans.push({ first, last, bytes, count: visible, consumed, unpaired });
      count += visible;
    }
    first = last + 1;
  }
  return { spans, reason: 'No history available.', count };
}
