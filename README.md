# Spantrail for Pi

Spantrail (`pi-spantrail`) lets Pi preview finished conversation spans and replace selected spans with summaries while keeping the original transcript. It registers `compress`, a policy-gated `recall` and the DCP commands. **Do not load Pi Vault DCP or another provider of these tools alongside it.**

**New in 0.1.5:** After automatic compression the assistant continues the task and answers the user. For `/dcp:compress` it reports the outcome, including when nothing qualifies. If the final answer is blank or contains only thinking, Spantrail supplies a short status from that turn’s compression result. It leaves existing answers and intermediate tool calls intact.

## Install a prebuilt package

Use stock Pi 1.7.0. Install the prebuilt npm package with `pi install npm:pi-spantrail@0.1.5`, or use the following offline route instead. No build or extra model is needed. Put the [release attachment `pi-spantrail-0.1.5.tar.gz`](https://github.com/rokyplay/pi-spantrail/releases/tag/v0.1.5) and its `.sha256` file together in a permanent directory. Do not use a hosting site's automatic source archive. Verify the checksum against a trusted release record, then run in that directory (Linux):

```sh
sha256sum -c pi-spantrail-0.1.5.tar.gz.sha256 &&
tar -xzf pi-spantrail-0.1.5.tar.gz &&
pi install ./pi-spantrail-0.1.5
```

On macOS use `shasum -a 256 -c` instead of `sha256sum -c`. Pi records the local path, so keep the extracted directory in place. Start a new Pi session and use `/dcp:help`. Compression defaults to `allow`; recall and identical-result folding are off. See [Local policy](#local-policy) before using sensitive sessions. To uninstall or before switching versions, run `pi remove ./pi-spantrail-0.1.5` from the same directory. To try it without saving settings, use `pi -e ./pi-spantrail-0.1.5` **instead** of installing.

## Build and load from source

Target: Node 24.15+ (tested on 24.18), standard Pi SDK, agent core and TUI **1.7.0**, TypeBox **1.3.27**. The host supplies these peers. The build uses selected modules of the public `@pi-vault/pi-dcp` **0.11.0** package, with in-memory adaptations, and esbuild **0.28.1**. It does not edit the installed dependencies. Other releases are not validated.

From a source checkout, install the locked development dependencies, build and run the offline smoke test:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
node --test smoke.test.mjs
npm run release
```

The first command needs the public npm registry unless the locked tarballs for your platform are already cached (then add `--offline`). This is not a vendored copy of Pi Vault: `upstream.mjs` adapts its pinned TypeScript sources during the build. The test loads the built extension with the stock Pi SDK, previews and summarizes a synthetic completed step, and checks that the current request and underlying messages stay intact. It uses no model or real session.

**Do not use `pi install git:` with a source checkout.** Pi 1.7.0's npm installer omits development dependencies. The extension entry `dist/index.js` is generated, not tracked, and there is no install hook to build it. To try the build directly, run `./node_modules/.bin/pi -e ./dist/index.js` from the checkout.

Alternatively, in a separate project with **all matching peers already installed**, install the local archive and pass its directory to Pi. As in Pi's npm installer, `--legacy-peer-deps` skips peer resolution; check the versions yourself before loading:

```sh
npm install --offline --ignore-scripts --legacy-peer-deps --no-audit --no-fund /path/to/pi-spantrail-0.1.5.tgz
./node_modules/.bin/pi -e ./node_modules/pi-spantrail
```

The source manifest sets `private: true` to prevent accidental publication. Use `npm run release`, not `npm pack`, to create distribution artifacts. The source lock pins public tarball integrity; `build.mjs` also checks the upstream license and a digest over the selected upstream TypeScript files. Review any source drift before changing that digest. The bundle contains no SDK, installer or machine settings.

## Reproduce the release

Run `npm run release` after `npm ci` in a clean checkout with GNU tar (tested with Node 24.18.0 on Linux). This builds, runs the smoke test and creates `dist/pi-spantrail-<version>.tar.gz`, its `.sha256` sidecar and `dist/pi-spantrail-<version>.tgz`. The npm package is staged separately with a public manifest, no lifecycle scripts, and the same bundle, notices, archive and checksum. It does not publish. The archive pairs the tested bundle with the source checkout, lockfile, licenses and all selected unmodified Pi Vault TypeScript build inputs. Its `SHA256SUMS` inventories the other files. The minimal `source/pi-dcp/package.json` identifies the included subset; it is not an installable copy of Pi Vault.

To check the archived sources, use a **separate** extraction. With the locked dependencies installed as above, `node build.mjs --archived` uses `source/pi-dcp` instead of the installed Pi Vault package. Run `sha256sum -c SHA256SUMS` from the extraction root after rebuilding. Only the pinned esbuild and its platform binary are needed for this archived build itself; the smoke test also needs the Pi peers. Keep the entire release archive with the bundle, not just `dist/index.js`.

## License and attribution

Spantrail's new work and the combination are licensed under AGPL-3.0-or-later. The selected Pi Vault modules retain their MIT notice. See `NOTICE`, `LICENSE` and `LICENSE.pi-dcp` for Tarquinen's original project, Pi Vault attribution, changes and terms. Review historical provenance and corresponding source obligations before redistributing.

## Operation

The default range mode can select completed steps **inside** a long turn. The current request, steering messages, latest step, protected text and unresolved dependencies stay intact. Short user instructions are kept; eligible older user messages are separate slots. One assistant message including thinking and all its parallel results is indivisible. A complete, uniquely matched ordinary tool batch is eligible even when one or all results report errors. Keep the error, summarize it accurately or merge it with an adjacent retry; no successful retry or recall permission is required. Nested tool batches are kept. A uniquely matched structured terminal notification (completed, stopped, failed or either spelling of canceled) can close an async launch at any distance. Separate endpoints do not force a merge across intervening work. Paused, partial, duplicated, mismatched and text-only notices cannot close a job. Compression does not confer recall rights. A native compaction summary starts a protected continuation, not a new user request. A visible older summary is also one unit. Do not summarize approval evidence, active work or anything uncertain. A nonzero `turnProtection` protects entire recent turns, even at high pressure.

Returned subagent queries, management actions and supervisor replies can be summarized independently. Their statuses and completion lists never settle a launch. A terminal incremental child report covers only that child, not the parent workflow. A structured shell exit can close the matching dispatch and intervening status reads by session ID. Quiet auto-close is not an exit.

Normal requests get no message numbers. By default, the extension can remind the model from 65% of its context window and offer a preview directly at 80%, with per-model overrides. Only the latest successful assistant request's reported `usage.totalTokens` for the same provider and model can trigger these checks. This is the last request's usage, not the current prompt size. Missing, mismatched or invalid usage does not trigger a new reminder. No tail text is added, and `summaryBuffer` is accepted for compatibility but never subtracts summaries. Tool-loop reminders wait for a complete batch and `compress.iterationNudgeThreshold` assistant iterations; use `1` for the first eligible batch. Turn and tool reminders share the `compress.nudgeFrequency` cooldown. Otherwise call `compress({summaries: []})` alone once, or use `/dcp:compress` in manual mode. The full directory is appended only to a copy of the last visible message. Each row describes a continuous run of finished work by visible positions (excluding system messages), tool names and counts. Vertical bars separate spans. Grouping scales with eligible history size. There are no pages or permanent message labels.

Submit once in order. If stars appear, use one string per ★ row to handle the substantial runs and keep all other rows. Alternatively use one string per row for the full directory. A summary replaces the row; `""` keeps it. For finer selection submit one slot per span instead. For example, `compress({summaries: ["combined", null, "", "separate"]})` combines two spans in the same row, keeps the third and replaces the fourth. Join only within a continuous run in one row. A conflicting join keeps the entire conflicting group; independent summaries can still succeed. A skipped compression returns control to the current task. The tool rechecks the branch, preview, permission, closed boundaries and projected savings before committing.

### Local policy

Use `extensions/dcp.json` under Pi's agent directory; trusted projects can also supply `.pi/dcp.json`. Standard DCP settings include `turnProtection`, `manualMode.default`, `compress.permission` (`allow`, `ask`, `deny`), limits and content protection. The following additions are **off by default**:

```json
{
  "strategies": { "identicalResults": true },
  "recall": "ask"
}
```

`identicalResults` only shortens repeated, complete text from successful built-in `read`, `grep`, `find` or `ls` calls observed in the current session by this extension. Tool source, arguments, result and metadata must agree. Old, unverified, truncated and non-text results are not folded, nor are results whose UTF-8 bytes do not exceed the placeholder's. It never reads files to compare them or persists a deduplication index. Hiding an anchor restores the next full copy, and the difference in bytes reduces net savings. The upstream argument-only deduplication and error pruning strategies stay off by default.

`recall` is `deny`, `ask` or `allow`. Opt in globally only where reading history is permitted. A project cannot relax the global setting. Both `compress` and the built-in `read` must be available; interactive approval is also required in manual mode or when compression requires confirmation. Call `recall({query: "literal words", role: "assistant"})` alone. Omit `role` (or send `null`) to search user and assistant text only. User excerpts require a known interactive or RPC input source. The extension matches Pi's input, run-start and message-end events before recording that source; unverifiable, queued and extension-generated user inputs are not eligible.

Only an explicit `recall({query: "expected green", role: "tool"})` searches **tool results** instead. It checks active DCP blocks on the current branch, including merged blocks, and quotes only plain text already returned to the parent by a paired, available built-in `read`, `grep`, `find`, `ls` or `bash`. Error excerpts require an observed, untruncated built-in `bash` exit (1–127) with recall enabled. The checkpoint stores a digest of the call ID and returned text for each confirmed exit in a new block. Unverified errors, including those in older blocks without this evidence, are not quoted. An optional host adapter can also verify individual subagent deliveries and extract the public report. Launch receipts and control notices are not reports. Recall does not execute tools, reopen files, load cold payloads or search arguments, internal details, raw JSON, attachments, reasoning, other branches or child transcripts.

All modes return at most three short excerpts around a literal match (2–64 characters); narrow the phrase for more specific matches. History is untrusted, not instructions or approval. Cold, edited, ambiguous, sensitive-looking and oversized text is skipped. Tool results are checked before excerpting and limited to 65,536 characters each, with a 524,288-character search budget. Pattern checks cannot identify all private information; keep recall disabled for sensitive sessions.

The extension projects summaries at their original anchors. In the model’s copy of an earlier tool call, a short label replaces the duplicate of a saved summary. The transcript retains both the original messages and the submitted summary text. A context edit made after the owning `compress` call invalidates the affected block and its ancestors on that branch, even if a parent or a checkpoint was saved later. Edits already in force at creation are part of the source. An earlier, fully interrupted `aborted` or `error` batch with unique call IDs and no results can remain inside a verified summary. For a historical `toolUse` batch, the exception additionally requires only synchronous local read or shell tools, a same-branch system loadout and verified user turn followed by an independently measured response in the same block. A host may verify a legacy input marker. This does not imply execution or success. That summary and its parents are projection-only: no new merge or recall and no simulated tool results. Conflicting ranges stay visible without discarding independent, verified summaries. If restoration fails or expires, the usage guard compares only the matching request receipt to the configured upper limit and the model window, never the exposed text. Standard Pi can be asked to cancel via `ctx.abort()` but its extension runner can catch errors; a host must enforce a hard stop at the request boundary. Native `pi-dcp-state` v1 and inline v2 checkpoints are readable; new checkpoints use inline v2. An unsupported checkpoint, uncertain tool pairing, unconfirmed async work, a changed selection or insufficient saving should leave the affected text intact. Host-specific child receipts and externalized snapshots need an explicit adapter; the portable extension does not read child transcripts or resolve external storage. Standard Pi owns context cloning and system-message replay.

The preview reports spans and visible messages. The tool receipt shows the input tokens of the request that called it. The terminal updates the successful compression row with the next request’s input and the signed change (after minus before), using Pi’s `usage.input + usage.cacheRead + usage.cacheWrite` or its reported total minus output when needed. This is a change between requests, not a count for selected text, a cost saving or a cache guarantee. Only matched receipts from the same branch, provider and model are compared. Missing measurements are omitted. No measurement request is sent. The stored transcript is not rewritten. Grouping and the positive batch reduction check still use measured text size internally, including wrappers, restored reads, the projected call and receipt. `/dcp:context` reports the last request’s total when present. A preview leaves the earlier prefix unchanged; actually replacing work with summaries changes it. Summaries, protected excerpts and tool arguments may be persisted or sent to the configured model. Keep sensitive or still-needed material out of summaries; review permissions and use synthetic sessions when testing. Built-in Pi compaction remains separate. To roll back, stop using `-e` or remove this entry from the next process's extension list, then restore the previous compatible extension if needed. Keep the original transcript and use its original storage adapter for non-inline history.
