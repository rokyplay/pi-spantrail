import { trigger } from './units.mjs';

const changes = {
  'config.ts': [
    ['  config.compress.protectedTools = ["compress"];', ''],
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
    [/    summaryBuffer: Type.Boolean\(\{[\s\S]*?\n    \}\),/u, '    summaryBuffer: Type.Boolean({ default: false, description: "Legacy compatibility only; request usage is not adjusted" }),'],
    ['    deduplication: DeduplicationConfigSchema,', `    identicalResults: Type.Boolean({ default: false }),
    deduplication: DeduplicationConfigSchema,`],
    ['    strategies: StrategiesConfigSchema,', `    recall: Type.Union([Type.Literal("allow"), Type.Literal("ask"), Type.Literal("deny")], { default: "deny" }),
    strategies: StrategiesConfigSchema,`],
  ],
  'commands/compress.ts': [
    [/const TRIGGER =\s+"[^"\n]*";/u, `const TRIGGER =\n  ${JSON.stringify(trigger)};`],
  ],
  'compress/blocks.ts': [
    ['        state.subAgentResultCache,', ''],
    ['      messagesState.blocksById.delete(blockId);', `      block.startIndex = block.endIndex = block.anchorIndex = -1;
      block.parentBlockIds = [];
      block.effectiveMessageIndices = [];
      block.effectiveToolIds = [];`],
    ['import { countMessageTokens, countTokens } from "../utils/tokens.ts";', 'import { historySummary } from "spans:projection";'],
    ['      summaryTokens: countTokens(summary),', '      summaryBytes: Buffer.byteLength(historySummary(summary)),'],
    [/  const savings =[\s\S]*?(?=\n  return \{)/u, ''],
    ['${COMPRESSED_BLOCK_HEADER}${savings}.', '${COMPRESSED_BLOCK_HEADER}.'],
    [/export function getActiveSummaryTokenUsage[\s\S]*?\n\}/u, ''],
    ...[['startIndex, endIndex', 'startIndex', 'endIndex', '      '], ['index, index', 'index', 'index', '    ']].map(([bounds, first, last, indent]) => {
      const line = `${indent}const selection = resolveSelection(messages, ${bounds}, state);`;
      const input = first === 'index' ? 'target' : 'entry';
      return [new RegExp(`${RegExp.escape(line)}(?:\\n${indent}if \\(selection.startIndex [^\\n]+\\n[^\\n]+\\n${indent}\\})?`, 'u'), `${line}
${indent}if (selection.startIndex !== ${first} || selection.endIndex !== ${last} ||
${indent}    JSON.stringify(selection.consumedBlockIds) !== JSON.stringify(${input}.consumed)) {
${indent}  throw new Error("Compression boundaries changed. Nothing compressed.");
${indent}}`];
    }),
    ['      compressedTokens,\n      directMessageIndices,\n      directToolIds: entry.selection.directToolIds,', `      compressedBytes: (args.content ?? args.targets)[offset].visibleBytes,
      directMessageIndices,
      directToolIds: collectToolIds(messages, directMessageIndices),`],
    [/    const compressedTokens =\s+entry\.selection\.consumedBlockIds\.reduce\([\s\S]*?\}, 0\);/u, '    const visibleCount = (args.content ?? args.targets)[offset].visibleCount;'],
    ['      effectiveMessageIndices: entry.selection.messageIndices,', '      visibleCount,\n      effectiveMessageIndices: entry.selection.messageIndices,'],
    ['    totalCompressed += entry.effectiveMessageIndices.length;', '    totalCompressed += entry.visibleCount;'],
  ],
  'tui/compress-render.ts': [
    ['      messagesCompressed: result.messagesCompressed,', '      messagesCompressed: result.messagesCompressed,\n      netBytes: result.netBytes,'],
    ['  const selected = mode === "range" ? record?.content : record?.targets;', `  const summaries = record?.summaries;
  const selected = mode === "range" ? record?.content : record?.targets;`],
    ['  if (Array.isArray(selected)) {', `  if (Array.isArray(summaries)) {
    const count = summaries.filter(text => typeof text === "string" && text.trim()).length;
    const ranges = summaries.filter(item => Number.isSafeInteger(item?.from) && Number.isSafeInteger(item?.to));
    const label = !summaries.length ? "preview" : ranges.length ?
      "spans " + ranges.map(({ from, to }) => from === to ? from : from + "–" + to).join(", ") : count + " summaries";
    line += dcpTheme.fg("muted", " · " + label);
  } else if (Array.isArray(selected)) {`],
    ['    if (!options.expanded) return new TruncatedText(header);', '    if (!options.expanded) return new TruncatedText(Number.isFinite(meta.netBytes) && originalText ? dcpTheme.fg("text", originalText) : header);'],
    ['  const originalText = extractOriginalText(result);', '  const originalText = cleanReceipt(extractOriginalText(result));'],
    ['import { flattenDcpLabel, formatDcpTokens } from "./formatters.ts";', 'import { flattenDcpLabel } from "./formatters.ts";\nimport { cleanReceipt } from "spans:projection";'],
    [/^  parts\.push\(theme\.fg\("text", `\$\{formatDcpTokens\(meta\.compressedTokens, true\)\} input`\)\);\n  parts\.push\(theme\.fg\("text", `\$\{formatDcpTokens\(meta\.summaryTokens, true\)\} summary`\)\);\n/mu, ''],
  ],
  'messages/inject.ts': [
    ['import { getActiveSummaryTokenUsage } from "../compress/blocks.ts";', ''],
    [/  let effectiveOverMax = overMax;[\s\S]*?\n  if \(!overMin\)/u, '  const effectiveOverMax = overMax;\n  if (!overMin)'],
    [/import \{ formatMessageMarker, formatMessageRef, getMessageKey \}[\s\S]*?import \{ stripHallucinationsFromString \} from "\.\/strip\.ts";/u, `import { formatMessageRef, getMessageKey } from "../utils/message-ids.ts";
import { appendText } from "../utils/message-content.ts";`],
    [/import \{ CONTEXT_LIMIT_NUDGE, TURN_NUDGE, ITERATION_NUDGE \} from "\.\.\/prompts\/nudges\.ts";(?:\nimport \{ allowNudge \} from "spans:projection";)?/u, `import { allowNudge } from "spans:projection";
const CONTEXT_LIMIT_NUDGE = "Space is tight. Compress finished work before continuing the task.";
const TURN_NUDGE = "Consider compress for substantial finished work as part of the task.";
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
    ['      errorText: msg.isError ? extractToolResultText(msg) : undefined,', '      get errorText() { return msg.isError ? extractToolResultText(msg) : undefined; },'],
    [/^      (?:get tokenCount\(\) \{ return countMessageTokens\(msg\); \}|tokenCount: countMessageTokens\(msg\)),/mu, ''],
    ['import { countMessageTokens } from "../utils/tokens.ts";', ''],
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
    [/^        (?:get tokenCount\(\) \{ return result\?\.tokenCount; \}|tokenCount: result\?\.tokenCount),/mu, ''],
  ],
  'state/persistence.ts': [
    ['    !isNonNegativeInteger(value.compressedTokens) ||\n    !isNonNegativeInteger(value.summaryTokens) ||', ''],
    ['    compressedTokens: value.compressedTokens,\n    summaryTokens: value.summaryTokens,', `    compressedBytes: isNonNegativeInteger(value.compressedBytes) ? value.compressedBytes : undefined,
    summaryBytes: isNonNegativeInteger(value.summaryBytes) ? value.summaryBytes : undefined,`],
    ['function parseNumberPairs(value: unknown): Array<[string, number]> {', 'function parsePruned(value: unknown) {'],
    ['pruneTools: parseNumberPairs(value.pruneTools)', 'pruneTools: parsePruned(value.pruneTools)'],
    [/      isString\(entry\[0\]\) &&\n      isNonNegativeInteger\(entry\[1\]\)\n    \) \{\n      byKey.set\(entry\[0\], entry\[1\]\);/u, '      isString(entry[0])\n    ) {\n      byKey.set(entry[0], true);'],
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
  'commands/register.ts': [
    ['lifetimeCommand(parentDir)', 'lifetimeCommand(parentDir, config.storage)'],
    ['const usage = ctx.getContextUsage();', 'const usage = lastRequestUsage(ctx);'],
  ],
  'tui/panel.ts': [
    ['loadAllSessionStats(parentDir)', 'loadAllSessionStats(parentDir, config.storage)'],
    ['contextUsage: ctx.getContextUsage() ?? undefined,', 'contextUsage: lastRequestUsage(ctx),'],
  ],
  'commands/context.ts': [
    [/  let tokens: string;[\s\S]*?\n  \}\n/u, ''],
    ['["Tokens", tokens],', '...(usage ? [["Last request usage (tokens)", String(usage.tokens)]] : []),'],
  ],
  'commands/sweep.ts': [[', ~${result.tokensSaved} tokens saved', '']],
  'tui/panel-model.ts': [
    [/function formatContext\([\s\S]*?\n\}/u, ''],
    ['{ id: "overview:context", label: "Context", detail: formatContext(contextFacts.usage) },', '...(contextFacts.usage ? [{ id: "overview:context", label: "Last request usage (tokens)", detail: String(contextFacts.usage.tokens) }] : []),'],
    ['    detail: `${mode} · ${formatDcpTokens(block.compressedTokens, true)} tokens`,', '    detail: mode,'],
    ['  estimated = false,', ''],
    ['  return estimated ? formatDcpTokens(value, true) : String(value);', '  return `${value}`;'],
    ['"Unavailable" : formatDcpTokens(value);', '"Unavailable" : String(value);'],
  ],
  'strategies/purge-errors.ts': [
    ['import { countTokens } from "../utils/tokens.ts";', ''],
    [/export function estimatePurgedInputSavings[\s\S]*?\n\}/u, ''],
  ],
  'strategies/runner.ts': [
    ['import { estimatePurgedInputSavings, isStaleError }', 'import { isStaleError }'],
    [/        const tokens =\n[\s\S]*?entry.tokenCount \?\? 0\);/u, ''],
    ['      const tokens = estimatePurgedInputSavings(entry.parameters);', ''],
    ['    const tokens = entry.tokenCount ?? 0;', ''],
  ],
  'tui/formatters.ts': [[/export function formatDcpTokens\([\s\S]*?\n\}/u, '']],
};

export function adapt(name, source) {
  for (const [from, to] of changes[name] ?? []) {
    if (to && source.includes(to)) continue;
    const before = typeof from === 'string' ? from : source.match(from)?.[0];
    if (!before || source.split(before).length !== 2) throw new Error(`Unsupported Pi DCP source: ${name} (${String(from).slice(0, 60)})`);
    source = source.replace(before, () => to);
  }
  if (name === 'commands/register.ts' || name === 'tui/panel.ts') source = `import { lastRequestUsage } from "spans:projection";\n${source}`;
  if (name === 'tui/panel-model.ts') source = source.replace(/^    \{\n      id: "statistics:[^"]*token[^"]*",[\s\S]*?^    \},\n/gmu, '');
  if (name === 'strategies/runner.ts') source = source
    .replaceAll(', tokensSaved: 0', '').replaceAll(', tokensSaved,', ',')
    .replaceAll(', tokens);', ', true);').replace(/^.*tokensSaved.*\n/gmu, '');
  return source.replace(/^.*(?:pruneTokenCounter|totalPruneTokens|totalTokensSaved|import \{ formatDcpTokens \}).*\n/gmu, '')
    .replaceAll('tokenCount: 0, ', '')
    .replace(/(compressed|summary)Tokens/giu, '$1Bytes');
}
