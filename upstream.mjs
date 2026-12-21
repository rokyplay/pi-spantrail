const changes = {
  'config.ts': [
    ['  config.compress.maxContextLimit = 200000;\n  config.compress.minContextLimit = 100000;', `  config.compress.maxContextLimit = "80%";
  config.compress.minContextLimit = "65%";
  config.compress.nudgeFrequency = 15;
  config.strategies.deduplication.enabled = false;
  config.strategies.purgeErrors.enabled = false;`],
  ],
  'capabilities.ts': [
    ['(state.compressPermission ?? config.compress.permission) === "deny"', 'state.compressPermission === "deny" || config.compress.permission === "deny"'],
  ],
  'config-schema.ts': [
    ['    deduplication: DeduplicationConfigSchema,', `    identicalResults: Type.Boolean({ default: false }),
    deduplication: DeduplicationConfigSchema,`],
    ['    strategies: StrategiesConfigSchema,', `    recall: Type.Union([Type.Literal("allow"), Type.Literal("ask"), Type.Literal("deny")], { default: "deny" }),
    strategies: StrategiesConfigSchema,`],
  ],
  'commands/compress.ts': [
    [/const TRIGGER =\s+"[^"\n]*";/u, 'const TRIGGER =\n  "Summarize only finished rows from the appended directory. Keep active work intact. Stop if no directory follows.";'],
  ],
  'compress/blocks.ts': [
    ['      messagesState.blocksById.delete(blockId);', `      block.startIndex = block.endIndex = block.anchorIndex = -1;
      block.parentBlockIds = [];
      block.effectiveMessageIndices = [];
      block.effectiveToolIds = [];`],
    ['import { countMessageTokens, countTokens } from "../utils/tokens.ts";', `import { countTokens } from "../utils/tokens.ts";
import { historySummary } from "spans:projection";`],
    ['      summaryTokens: countTokens(summary),', '      summaryTokens: countTokens(historySummary(summary)),'],
    ...[['startIndex, endIndex', 'startIndex', 'endIndex', '      '], ['index, index', 'index', 'index', '    ']].map(([bounds, first, last, indent]) => {
      const line = `${indent}const selection = resolveSelection(messages, ${bounds}, state);`;
      const input = first === 'index' ? 'target' : 'entry';
      return [new RegExp(`${RegExp.escape(line)}(?:\\n${indent}if \\(selection.startIndex [^\\n]+\\n[^\\n]+\\n${indent}\\})?`, 'u'), `${line}
${indent}if (selection.startIndex !== ${first} || selection.endIndex !== ${last} ||
${indent}    JSON.stringify(selection.consumedBlockIds) !== JSON.stringify(${input}.consumed)) {
${indent}  throw new Error("Compression boundaries changed. Nothing compressed. Stop; do not retry.");
${indent}}`];
    }),
    ['      compressedTokens,\n      directMessageIndices,\n      directToolIds: entry.selection.directToolIds,', `      compressedTokens: (args.content ?? args.targets)[offset].visibleTokens,
      directMessageIndices,
      directToolIds: collectToolIds(messages, directMessageIndices),`],
    [/    const compressedTokens =\s+entry\.selection\.consumedBlockIds\.reduce\([\s\S]*?\}, 0\);/u, '    const visibleCount = (args.content ?? args.targets)[offset].visibleCount;'],
    ['      effectiveMessageIndices: entry.selection.messageIndices,', '      visibleCount,\n      effectiveMessageIndices: entry.selection.messageIndices,'],
    ['    totalCompressed += entry.effectiveMessageIndices.length;', '    totalCompressed += entry.visibleCount;'],
  ],
  'tui/compress-render.ts': [
    ['      messagesCompressed: result.messagesCompressed,', '      messagesCompressed: result.messagesCompressed,\n      estimatedNetTokens: result.estimatedNetTokens,'],
    ['  const selected = mode === "range" ? record?.content : record?.targets;', `  const summaries = record?.summaries;
  const selected = mode === "range" ? record?.content : record?.targets;`],
    ['  if (Array.isArray(selected)) {', `  if (Array.isArray(summaries)) {
    const count = summaries.filter(text => typeof text === "string" && text.trim()).length;
    const label = summaries.length ? count + "/" + summaries.length + " summaries" : "preview";
    line += dcpTheme.fg("muted", " · " + label);
  } else if (Array.isArray(selected)) {`],
    ['    if (!options.expanded) return new TruncatedText(header);', '    if (!options.expanded) return new TruncatedText(isFiniteNonNegative(meta.estimatedNetTokens) && originalText ? dcpTheme.fg("text", originalText) : header);'],
  ],
  'messages/inject.ts': [
    [/import \{ formatMessageMarker, formatMessageRef, getMessageKey \}[\s\S]*?import \{ stripHallucinationsFromString \} from "\.\/strip\.ts";/u, `import { formatMessageRef, getMessageKey } from "../utils/message-ids.ts";
import { appendText } from "../utils/message-content.ts";`],
    [/import \{ CONTEXT_LIMIT_NUDGE, TURN_NUDGE, ITERATION_NUDGE \} from "\.\.\/prompts\/nudges\.ts";(?:\nimport \{ allowNudge \} from "spans:projection";)?/u, `import { allowNudge } from "spans:projection";
const CONTEXT_LIMIT_NUDGE = "Space is tight. Check compress once for finished work.";
const TURN_NUDGE = "Consider compress for substantial finished work.";
const ITERATION_NUDGE = TURN_NUDGE;`],
    [/export function assignMessageRefs\(state: SessionState, messages: AgentMessage\[\]\): void \{[\s\S]*?for \(let i = 0; i < messages.length; i\+\+\) \{/u, `export function assignMessageRefs(state: SessionState, messages: AgentMessage[], start = 0, prefixCounters = new Map<string, number>()): void {
  if (start === 0) state.messageIds.byIndex.clear();
  for (let i = start; i < messages.length; i++) {`],
    [/\n\}\n\n\/\*\*\n \* Inject compact markers [\s\S]*?\nexport function injectCompressNudges\(/u, '\n}\n\nexport function injectCompressNudges('],
    [/  if \(!contextUsage\) return messages;[\s\S]*?  if \(state.compressPermission === "deny"\) return messages;/u, `  if (messages.length === 0) return messages;
  if (state.manualMode) return messages;
  if (state.compressPermission === "deny") return messages;
  if (!contextUsage) return applyAnchoredNudges(state, config, messages, runtimePrompts);`],
    ['  if (!overMin) return messages;', `  if (!Number.isFinite(contextUsage.tokens) || !overMin) return applyAnchoredNudges(state, config, messages, runtimePrompts);
  if (!allowNudge(state, config, effectiveOverMax)) return applyAnchoredNudges(state, config, messages, runtimePrompts);`],
    ['    if (!nudgeText) continue;', `    if (!nudgeText) continue;
    nudgeText = "[DCP reminder, not a user request] " + nudgeText;`],
    ['    result[i] = appendNudgeText(msg, nudgeText);', `    if (msg.role === "assistant") {
      const pending = new Set(msg.content.flatMap(part => part.type === "toolCall" ? [part.id] : []));
      if (pending.size) {
        let last = i;
        while (pending.size && last + 1 < messages.length) {
          const next = messages[last + 1];
          if (next.role !== "toolResult" || !pending.delete(next.toolCallId)) break;
          last++;
        }
        const reply = messages[last];
        if (pending.size || reply.role !== "toolResult") continue;
        result[last] = { ...reply, content: [...reply.content, { type: "text", text: nudgeText }] };
        changed = true;
        continue;
      }
    }
    result[i] = appendNudgeText(msg, nudgeText);`],
  ],
  'state/tool-cache.ts': [
    ['      errorText: msg.isError ? extractToolResultText(msg) : undefined,\n      tokenCount: countMessageTokens(msg),', `      get errorText() { return msg.isError ? extractToolResultText(msg) : undefined; },
      get tokenCount() { return countMessageTokens(msg); },`],
    [/      const parameters =\s+typeof p.arguments[\s\S]*?      const entry: ToolParameterEntry = \{[\s\S]*?filePaths: uniquePaths\(\[\.\.\.directFilePaths, \.\.\.\(result\?\.nestedFilePaths \?\? \[\]\)\]\),/u, `      const tool = (p.name as string) ?? "unknown";
      const entry: ToolParameterEntry = {
        tool,
        get parameters() { return p.arguments ?? {}; },
        get filePaths() {
          const args = p.arguments;
          const parameters = typeof args === "object" && args !== null && !Array.isArray(args) ? args as Record<string, unknown> : {};
          return uniquePaths([...getFilePathsFromParameters(tool, parameters), ...(result?.nestedFilePaths ?? [])]);
        },`],
    ['        error: result?.errorText,', '        get error() { return result?.errorText; },'],
    ['        tokenCount: result?.tokenCount,', '        get tokenCount() { return result?.tokenCount; },'],
  ],
  'state/persistence.ts': [
    ['export function serializeDcpSnapshot(\n  state: SessionState,\n  ownerSessionId = state.sessionId,', `export function snapshotRefs(state: SessionState) {
  return sorted(state.messageIds.byRawId, ([a], [b]) => a.localeCompare(b));
}

export function serializeDcpSnapshot(
  state: SessionState,
  ownerSessionId = state.sessionId,
  includeRefs = true,`],
    ['      byRawId: sorted(state.messageIds.byRawId, ([a], [b]) => a.localeCompare(b)),', '      byRawId: includeRefs ? snapshotRefs(state) : [],'],
    ['export function durableStateFingerprint(state: SessionState): string | undefined {\n  const snapshot = serializeDcpSnapshot(state, "owner");', 'export function durableStateFingerprint(state: SessionState, snapshot = serializeDcpSnapshot(state, "owner", false)): string | undefined {'],
    ['  return JSON.stringify(durable);', '  return JSON.stringify({ ...durable, ownerSessionId: "owner" });'],
    ['loadAllSessionStats(parentDir: string)', 'loadAllSessionStats(parentDir: string, storage)'],
    ['    let hasHeader = false;', '    const ancestors = [];\n    let hasHeader = false;'],
    ['JSON.parse(line)', 'storage?.parse ? storage.parse(line) : JSON.parse(line)'],
    ['const snapshot = parseDcpSnapshot(entry.data);', `const snapshot = parseDcpSnapshot(storage?.expand ? storage.expand(entry.data, ancestors) : entry.data);
        if (storage?.expand) ancestors.push(entry);`],
  ],
  'commands/lifetime.ts': [
    ['lifetimeCommand(sessionsParentDir: string)', 'lifetimeCommand(sessionsParentDir: string, storage)'],
    ['loadAllSessionStats(sessionsParentDir)', 'loadAllSessionStats(sessionsParentDir, storage)'],
  ],
  'commands/register.ts': [['lifetimeCommand(parentDir)', 'lifetimeCommand(parentDir, config.storage)']],
  'tui/panel.ts': [['loadAllSessionStats(parentDir)', 'loadAllSessionStats(parentDir, config.storage)']],
};

export function adapt(name, source) {
  for (const [from, to] of changes[name] ?? []) {
    if (source.includes(to)) continue;
    const before = typeof from === 'string' ? from : source.match(from)?.[0];
    if (!before || source.split(before).length !== 2) throw new Error(`Unsupported Pi DCP source: ${name} (${String(from).slice(0, 60)})`);
    source = source.replace(before, () => to);
  }
  return source;
}
