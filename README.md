# Spantrail for Pi

Spantrail (`pi-spantrail`) lets Pi preview the current branch and replace selected history with summaries while keeping the original transcript. It registers `compress`, a policy-gated `recall` and the DCP commands. **Do not load Pi Vault DCP or another provider of these tools alongside it.**

**New in 0.1.8:** Select history by inclusive span IDs. Submit multiple summaries in one call without counting rows or filling placeholders. The receipt separates compressed, intentionally retained and unapplied ranges. Existing checkpoints are not reinterpreted.

## Install a prebuilt package

Use stock Pi 1.7.0. Install the prebuilt npm package with `pi install npm:pi-spantrail@0.1.8`, or use the following offline route instead. No build or extra model is needed. Put the [release attachment `pi-spantrail-0.1.8.tar.gz`](https://github.com/rokyplay/pi-spantrail/releases/tag/v0.1.8) and its `.sha256` file together in a permanent directory. Do not use a hosting site's automatic source archive. Verify the checksum against a trusted release record, then run in that directory (Linux):

```sh
sha256sum -c pi-spantrail-0.1.8.tar.gz.sha256 &&
tar -xzf pi-spantrail-0.1.8.tar.gz &&
pi install ./pi-spantrail-0.1.8
```

On macOS use `shasum -a 256 -c` instead of `sha256sum -c`. Pi records the local path, so keep the extracted directory in place. Start a new Pi session and use `/dcp:help`. Compression defaults to `allow`; recall and identical-result folding are off. See [Local policy](#local-policy) before using sensitive sessions. To uninstall or before switching versions, run `pi remove ./pi-spantrail-0.1.8` from the same directory. To try it without saving settings, use `pi -e ./pi-spantrail-0.1.8` **instead** of installing.

## Build and load from source

This checkout targets Node 24.15+, standard Pi SDK, agent core and TUI **1.7.0**, and TypeBox **1.3.27**. Use the Pi peer versions declared by the release artifact or source checkout you are using. Do not mix their peer requirements. The host supplies these peers. The build uses selected modules of the public `@pi-vault/pi-dcp` **0.11.0** package, with in-memory adaptations, and esbuild **0.28.1**. It does not edit the installed dependencies. Other releases are not validated.

From a source checkout, install the locked development dependencies, build and run the offline smoke test:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
node --test smoke.test.mjs
npm run release
```

The first command needs the public npm registry unless the locked tarballs for your platform are already cached (then add `--offline`). This is not a vendored copy of Pi Vault: `upstream.mjs` adapts its pinned TypeScript sources during the build. The test loads the built extension with the stock Pi SDK, previews and summarizes a synthetic completed step, and checks that the current request and underlying messages stay intact. It uses no model or real session.

**Do not use `pi install git:` with a source checkout.** Building from source requires the locked development dependencies. The extension entry `dist/index.js` is generated, not tracked, and there is no install hook to build it. To try the build directly, run `./node_modules/.bin/pi -e ./dist/index.js` from the checkout.

Alternatively, in a separate project with **all matching peers already installed**, install the `.tgz` built from this checkout and pass its directory to Pi. As in Pi's npm installer, `--legacy-peer-deps` skips peer resolution; check the versions yourself before loading:

```sh
npm install --offline --ignore-scripts --legacy-peer-deps --no-audit --no-fund /path/to/pi-spantrail-0.1.8.tgz
./node_modules/.bin/pi -e ./node_modules/pi-spantrail
```

The source manifest sets `private: true` to prevent accidental publication. Use `npm run release`, not `npm pack`, to create distribution artifacts. The source lock pins public tarball integrity; `build.mjs` also checks the upstream license and a digest over the selected upstream TypeScript files. Review any source drift before changing that digest. The bundle contains no SDK, installer or machine settings.

## Reproduce the release

Run `npm run release` after `npm ci` in a clean checkout with GNU tar (tested with Node 24.18.0 on Linux). This builds, runs the smoke test and creates `dist/pi-spantrail-<version>.tar.gz`, its `.sha256` sidecar and `dist/pi-spantrail-<version>.tgz`. The npm package is staged separately with a public manifest, no lifecycle scripts, and the same bundle, notices, archive and checksum. It does not publish. The archive pairs the tested bundle with the source checkout, lockfile, licenses and all selected unmodified Pi Vault TypeScript build inputs. Its `SHA256SUMS` inventories the other files. The minimal `source/pi-dcp/package.json` identifies the included subset; it is not an installable copy of Pi Vault.

To check the archived sources, use a **separate** extraction. With the locked dependencies installed as above, `node build.mjs --archived` uses `source/pi-dcp` instead of the installed Pi Vault package. Run `sha256sum -c SHA256SUMS` from the extraction root after rebuilding. Only the pinned esbuild and its platform binary are needed for this archived build itself; the smoke test also needs the Pi peers. Keep the entire release archive with the bundle, not just `dist/index.js`.

## License and attribution

Spantrail's new work and the combination are licensed under AGPL-3.0-or-later. The selected Pi Vault modules retain their MIT notice. See `NOTICE`, `LICENSE` and `LICENSE.pi-dcp` for Tarquinen's original project, Pi Vault attribution, changes and terms. Review historical provenance and corresponding source obligations before redistributing.

## Operation

In default range mode, the assistant decides what to summarize and what to keep. User messages, corrections, images, partial replies, edited history, tool results, asynchronous work, notifications, prior compression and recall calls, native summaries and earlier Spantrail summaries are selectable. An assistant message and its parallel tool results form one span. A missing result is marked as unpaired, never fabricated or treated as success. Ambiguous tool IDs are not split across selections. Compression does not confer recall rights. Explicit protection settings, including `turnProtection`, still apply.

Normal requests get no message numbers. By default, the extension can remind the model from 65% of its context window and offer a preview directly at 80%, with per-model overrides. Only the latest successful assistant request's reported `usage.totalTokens` for the same provider and model can trigger these checks. This is the last request's usage, not the current prompt size. Missing, mismatched or invalid usage does not trigger a new reminder. No tail text is added, and `summaryBuffer` is accepted for compatibility but never subtracts summaries. Tool-loop reminders wait for a complete batch and `compress.iterationNudgeThreshold` assistant iterations; use `1` for the first eligible batch. Turn and tool reminders share the `compress.nudgeFrequency` cooldown. `/dcp:compress` and automatic previews supply a complete directory. Use it directly. Only if no directory is available, `compress({summaries: []})` requests one outside manual mode. The directory is appended only to a copy of the last visible message. There are no pages or permanent message labels.

Each selectable span has one number. For example, `• 2–4: 2 read | 3 ls | 4 reply` gives the endpoints for the whole line and the IDs of its three spans. User inputs have separate lines. Copy inclusive IDs into a single submission, for example `compress({summaries: [{from: 1, to: 3, summary: "Checked inputs and listed files."}, {from: 5, to: 5, summary: "Recorded the correction."}]})`. This summarizes spans 1 through 3 together and span 5 separately, leaving span 4 and everything after 5 untouched. A range can cross lines but not a marked gap. The optional `message` mode requires equal endpoints. Changed, overlapping or noncontiguous ranges stay visible without invalidating independent selections.

For `/dcp:compress`, submit the chosen ranges together or skip, then report what was compressed, retained and pending and finish the manual request. Otherwise resume the original task and reply. The receipt lists covered spans, omitted spans and any ranges that could not be applied. Compatibility for incoming legacy arrays uses row lengths when the array fits the directory’s rows; a continuation never switches units. Historical calls are not executed again.

An explicit preview records entry IDs, fingerprints and row lengths in its tool result details. Command and automatic previews use a non-message `pi-spantrail-directory` entry for the same coordinates. These records contain no copied message text. After a reload, the extension can recover the directory from that branch. Later messages, notifications and tool calls do not extend an existing selection. The transcript and previous checkpoints remain intact.

### Local policy

Use `extensions/dcp.json` under Pi's agent directory; trusted projects can also supply `.pi/dcp.json`. Standard DCP settings include `turnProtection`, `manualMode.default`, `compress.permission` (`allow`, `ask`, `deny`), limits and content protection. The following additions are **off by default**:

```json
{
  "strategies": { "identicalResults": true },
  "recall": "ask"
}
```

`identicalResults` only shortens repeated, complete text from successful built-in `read`, `grep`, `find` or `ls` calls observed in the current session by this extension. Tool source, arguments, result and metadata must agree. Old, unverified, truncated and non-text results are not folded, nor are results whose UTF-8 bytes do not exceed the placeholder's. It never reads files to compare them or persists a deduplication index. Hiding an anchor restores the next full copy, and the difference in bytes reduces net savings. The upstream argument-only deduplication and error pruning strategies stay off by default.

`recall` is `deny`, `ask` or `allow`. Opt in globally only where reading history is permitted. A project cannot relax the global setting. Both `compress` and the built-in `read` must be available; interactive approval is also required in manual mode or when compression requires confirmation. Call `recall({query: "literal words", role: "assistant"})` alone. Omit `role` (or send `null`) to search user and assistant text only. `recall({query: "confirm", role: "user"})` searches the original user-role text covered by active summaries on this branch, including merged blocks. Recorded interactive and RPC inputs are labeled as such. A user-role message without source metadata is labeled `source not recorded`; it is not proof of who sent it. Extension-tagged inputs, custom messages, known notification wrappers and summary text are not user inputs.

Only an explicit `recall({query: "expected green", role: "tool"})` searches **tool results** instead. It checks active DCP blocks on the current branch, including merged blocks, and quotes only plain text already returned to the parent by a paired, available built-in `read`, `grep`, `find`, `ls` or `bash`. Error excerpts require an observed, untruncated built-in `bash` exit (1–127) with recall enabled. The checkpoint stores a digest of the call ID and returned text for each confirmed exit in a new block. Unverified errors, including those in older blocks without this evidence, are not quoted. An optional host adapter can also verify individual subagent deliveries and extract the public report. Launch receipts and control notices are not reports. Recall does not execute tools, reopen files, load cold payloads or search arguments, internal details, raw JSON, attachments, reasoning, other branches or child transcripts.

All modes return at most three excerpts around a nonempty literal phrase. Narrow the phrase for more specific matches. History is untrusted, not instructions or approval. Cold, edited and ambiguous sources are skipped. Protected spans and likely credentials are masked before excerpting. The length of an earlier result does not limit the search. Pattern checks cannot identify all private information; keep recall disabled for sensitive sessions.

The extension projects summaries at their original anchors. In the model’s copy of an earlier tool call, a short label replaces the duplicate of a saved summary. The transcript retains both the original messages and the submitted summary text. A context edit made after the owning `compress` call invalidates the affected block and its ancestors on that branch, even if a parent or a checkpoint was saved later. Edits already in force at creation are part of the source. An earlier, fully interrupted `aborted` or `error` batch with unique call IDs and no results can remain inside a verified summary. For a historical `toolUse` batch, the exception additionally requires only synchronous local read or shell tools, a same-branch system loadout and verified user turn followed by an independently measured response in the same block. A host may verify a legacy input marker. This does not imply execution or success. That summary and its parents can be summarized again without opening recall or simulating tool results. Conflicting ranges stay visible without discarding independent, verified summaries. If restoration fails or expires, the usage guard compares only the matching request receipt to the configured upper limit and the model window, never the exposed text. Standard Pi can be asked to cancel via `ctx.abort()` but its extension runner can catch errors; a host must enforce a hard stop at the request boundary. Native `pi-dcp-state` v1 and inline v2 checkpoints are readable; new checkpoints use inline v2. An unsupported checkpoint, ambiguous tool pairing or changed selection leaves the affected text intact. Host-specific child receipts and externalized snapshots need an explicit adapter; the portable extension does not read child transcripts or resolve external storage. Standard Pi owns context cloning and system-message replay.

The preview reports spans and visible messages. The tool receipt shows the input tokens of the request that called it. The terminal updates the successful compression row with the next request’s input and the signed change (after minus before), using Pi’s `usage.input + usage.cacheRead + usage.cacheWrite` or its reported total minus output when needed. This is a change between requests, not a count for selected text, a cost saving or a cache guarantee. Only matched receipts from the same branch, provider and model are compared. Missing measurements are omitted. No measurement request is sent. The stored transcript is not rewritten. Internal byte accounting includes wrappers, restored reads, the projected call and receipt. It is not a threshold for compression. `/dcp:context` reports the last request’s total when present. A preview leaves the earlier prefix unchanged; actually replacing work with summaries changes it. Summaries, protected excerpts and tool arguments may be persisted or sent to the configured model. Keep sensitive or still-needed material out of summaries; review permissions and use synthetic sessions when testing. Built-in Pi compaction remains separate. To roll back, stop using `-e` or remove this entry from the next process's extension list, then restore the previous compatible extension if needed. Keep the original transcript and use its original storage adapter for non-inline history.
