# Discoverable viewer capabilities (#328)

`createCapabilityTools(control, options)` binds discovery and receipts to the same `ViewerControl` used by the UI, scripts and hosts. Standalone and embedded Ask use fixed tools by default. Discovery is a separate, opt-in mode for hosts. Hosts can opt embedded Ask into discovery with `ask: { transport, toolMode: 'discovery' }`. An embed exposes it as `viewer.capabilities`; `viewer.agentTools` retains #311's fixed-tool API. Existing script syntax, the interpreter and host methods are unchanged.

## Discovery and invocation

The model always sees five tools: `describeScene`, `listCapabilities`, `describeCapabilities`, `getOperationResult` and `invokeCapability`. The provider-facing schemas stay **identical throughout the conversation**. `listCapabilities` returns a bounded page of IDs/descriptions/availability. `describeCapabilities` returns detailed input and output-data schemas for requested IDs only. `invokeCapability` validates its input against that operation's selected schema before delegating to the existing agent facade and `execute`/`VERBS`.

```ts
const task = viewer.capabilities.begin();
await task.call('listCapabilities', { domain: 'surface', availableOnly: true });
await task.call('describeCapabilities', {
  ids: ['scene.select', 'surface.getSurfaceData'], version: 1,
});
const selection = await task.call('invokeCapability', {
  id: 'scene.select', version: 1, input: { object: 'Moon' },
});
const inventory = await task.call('invokeCapability', {
  id: 'surface.getSurfaceData', input: { object: 'Moon' },
});
const observed = await task.call('describeScene', {});
task.finish();
```

Use one task for a workflow. Top-level `call()` is a new one-call task, so it does not inherit previously described IDs. The typed host can also read `listCapabilities`, `describeCapabilities` and `getOperationResult` directly without starting or superseding work. Direct description is metadata inspection; the task's description call establishes that task's known IDs. Trusted task callers can retain existing operation tool names after describing them; models use the fixed invocation envelope.

IDs are `<domain>.<existingToolName>` at version 1. Writes are derived automatically from `VERBS`, including parameter schemas, host method and dispatch; bounded reads register alongside their existing implementations in `agent.ts`. There is no catalog-provided executable code, plugin loader, arbitrary JS, network or filesystem tool. Unknown versions, IDs, fields, enum values and invalid input types refuse before execution. Hosts lacking `getScene()` can read but cannot execute catalog writes.

Bounds: 12 items per list page, 160 search characters (at most 24 search words), eight descriptions per call, 16,000 input JSON characters, 64 retained operation receipts, and 20 model rounds with discovery (the fixed #311 adapter retains ten). Search ranks matching keywords, including operation IDs; domains/effects can narrow it. Described IDs remain usable for their task. Each description is bounded; schema results have a separate 16,000-character result budget, while ordinary results retain 6,000. Oversized results explicitly report omission rather than returning invalid JSON or a misleading complete prefix.

## Test discovery in the regular development viewer

Keep the existing local Ask proxy and `VITE_ASK_ENDPOINT` setup. In `vite dev`, add `?askMode=discovery` to the viewer URL (or `&askMode=discovery` alongside `catalog`/`entry`). The Ask panel shows a discreet **Discovery** or **Fixed** indicator only in development. An ordinary URL, unrecognized mode or production build stays fixed. This URL flag neither configures a proxy nor enables Ask where no endpoint exists.

Changing mode cancels the old task, disposes its tools and starts fresh model history, since the offered provider schemas differ. Back/forward changes synchronize immediately; programmatic URL replacements synchronize before the next request. Existing transcript rows remain inspectable. Production ignores this override and omits the indicator; embedded hosts retain their explicit `ask.toolMode` option.

The bounded real-catalog smoke uses the regular panel and URL flag rather than embedding a host:

```sh
# Start this checkout with VITE_ASK_ENDPOINT=http://127.0.0.1:8798 on port 5298.
# With the configured Anthropic key, this launches the existing local proxy.
ASK_MISSION_LIVE=1 node scripts/test-ask-mission-smoke.mjs
```

It runs the review's Ingenuity and MoonFall prompts in fresh browser/scene/conversation sessions, fixed then discovery. It records observed state and factual answer for review, partial/refused outcomes, model rounds, elapsed time and uncached/cache/output token counts with the existing proxy's estimated costs. A $0.50 estimated process guard and 600,000 raw-token guard bound the smoke; in-flight work may overshoot. Provider cache may be warm, so this is not a statistical benchmark. Reports default to `/tmp/ask-mission-smoke.json`; do not commit raw provider traces. Broader model comparisons, reviewed cheaper-model pricing and correctness-first optimization are tracked in [#332](https://github.com/AaronPlave/cosmolabe/issues/332), under #315 with no hard blockers. Controls a feature still lacks are listed under [Coverage](#coverage).

## Truthful outcomes and ownership

Every operation result carries a receipt with operation/version, viewer/scene/reload identity, task and operation IDs, status, requested references, verified exact references, current observation, warnings, provenance and verification level. Reads retain their domain data envelope; nested scientific metadata follows the existing public projection. Raw dataset endpoints and unapproved provenance remain withheld. Receipt state uses compact activity/place identity, clock/playback, tracked object, flight and camera pose/reference; it is a point-in-time observation, not another state store.

Statuses are `accepted`, `running`, `completed`, `refused`, `partial`, `cancelled` and `stale`. A flight completes only after its own observed `flightEnd`. Selection, activity, clock/playback and imagery writes read their existing semantic state back. Where the port has no semantic readback, a successful host return produces **partial / host-return**, with a `Not observable: …` warning that gives the operation's declared reason, rather than claiming verified UI parity. Discovery-mode Ask presents these as **unverified**. If the resulting viewer observation fails, even a successful operation becomes partial / host-return and retains its underlying tool result with an explicit warning. Capability lookups are counted separately from viewer steps. Camera poses use the port's existing km/reference-frame convention; no coordinates are transformed.

`onReceipt` reports accepted/running/final progress to the trusted host. Use the returned ID with `getOperationResult`; unknown/evicted IDs return null, never inferred success. Receipts survive scene reload as historical observations and retain their original scope; observations taken in a replacement scene are separately scoped. Reload invalidates tasks and described references, including hosts which mistakenly reuse scene IDs. A late model response cannot issue writes in the replacement scene. Manual camera takeover prevents further camera writes in the task; cancellation stops only that task's flight. Previous successful steps remain in place after a later failure. Nothing automatically replays writes or rolls back the view. A host's already-running asynchronous implementation must still honor its own scene/cancellation contract; the facade cannot undo arbitrary late side effects inside host code.

## Permissions and coverage

Read operations need no confirmation. Reversible viewer changes use the existing control ownership rules. Missing host methods and trusted `omitted` reasons appear in discovery. In an embed, `MountOptions.capabilities` supplies the policy to `viewer.capabilities` and discovery-mode Ask. Fixed-mode Ask enforces the same operation omissions; captures remain unavailable in that mode.

Capture and recording are classified as external. Execution requires both
`allowExternal: true` and a trusted `confirmExternal(operation, exactInput)`
callback. A model cannot grant either permission.

Changes to saved scene content have two levels. Host-authoring operations
(`upsertMeasurement`, `restoreMeasurements`, `createAnnotationLayer`,
`editAnnotation`, `saveBookmark`, `upsertBookmark`, `upsertEventQuery`,
`findEvent` and `findClosestApproach`) need the host to enable
`allowAuthoring`; their destructive input variants, such as a replacing
measurement restore or an annotation delete, also need
`confirmAuthoring(operation, exactInput)`. The four `authoring` operations
(`removeMeasurement`, `removeBookmark`, `removeEventQuery` and
`restoreViewState`) always need both. Scene ownership is checked again after
approval. Raw view-state capture stays trusted-host-only, so agents can
restore a state the host supplies but cannot export one.

Use the operation's description to inspect its effect, permission, method
dependencies and whether a particular input needs confirmation. UI presence
alone does not imply an agent operation, and an installed renderer plugin does
not automatically expose tools.

## Coverage

`capabilityCoverage()` in `@cosmolabe/control` is the machine-readable
inventory. Every registered operation is a `registered` row generated from the
live registry, with its UI, script verb, default-Ask exposure, effect,
permission and evidence. Event Finder, continuous timeline profiles (#359),
instruments, bookmarks, measurements, places, grids, imagery layers and surface
appearance are covered this way, so none of them has a feature-wide gap row.

Everything else is a named sub-capability with one status:

- **missing:** a viewer action that could be a shared operation and is not one yet.
- **host-only:** a trusted host can do it through `ViewerControl`; agents deliberately cannot.
- **unsupported:** no operation offers it, because it needs local files, the clipboard or the network, or claims something nothing can verify.

| Feature | Sub-capability | Status |
| --- | --- | --- |
| Observations | Browse, select, replay and pin observations; footprint and image display modes (#479) | missing |
| Observations | Archive search, runtime ingestion, projecting an undeclared image (#28, #150) | host-only |
| Imagery layers | Read and select a body's exclusive basemap (#480) | missing |
| Surface planner | Regions, candidates and estimates in the planner workspace; agent control deferred until there is a concrete use case (#250 owns the authoring UI only) | missing |
| Geographic layers | Import and export local geographic files | unsupported |
| Bookmarks / view sharing | Capture the portable view state | host-only |
| Bookmarks / view sharing | Copy a permalink; save or load a camera view file | unsupported |
| Instruments | Calibrated sensor measurements (#318) | unsupported |
| Terrain appearance / readiness | Arbitrary-region or planet-wide coverage as a readiness predicate | unsupported |

Each row also lists the registered operations that do cover its feature, and
the `ViewerControl` methods behind it. `CONTROL_CONTRACT_GAPS` classifies every
port method that has no operation of its own: **observed** (read through a
named operation or every receipt's viewer observation), **host-only**,
**infrastructure** (no user-facing meaning, such as the event channel and the
floating-origin restore) or **missing**. A missing method must appear in a
missing coverage row. `scripts/check-ask-capability-coverage.mjs` and
`scripts/ask-capability-contract.test.mjs` enforce this against the reviewed
operation manifest, together with names, effects and host permissions. New
controls for a missing row belong to that feature's issue.

## Providers and reproducible validation

Changing a provider's native tool list can invalidate Anthropic's signed thinking blocks and the cached prefix. The initial dynamic-schema experiment reproduced HTTP 400 with a message identifying the changed tools list. The final fixed five-tool surface preserves the list and append-only provider blocks; selected schemas are ordinary discovery results. See [Anthropic preserved thinking](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking) and [prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching).

OpenAI receives `strict: false` because optional fields must stay optional and the invocation input is validated locally against the selected schema. Discovery permits multiple requested calls in one model round, but `runAgent` still executes them **sequentially**, checking permission/cancellation/scene ownership between operations. The legacy fixed adapter retains its previous single-call setting. See [OpenAI function calling](https://developers.openai.com/api/docs/guides/function-calling). Anthropic uses its existing schema translation; neither adapter rewrites signed reasoning or retries writes.

Start this checkout's dev server on a dedicated unused port and verify its listener cwd, then run:

```sh
CL_VIEWER_URL=http://127.0.0.1:5298/ node scripts/test-capability-discovery.mjs
```

The harness loads the actual standalone viewer with the existing kernel-free Earth–Moon catalog and an explicitly synthetic activity. It checks activity/time/navigation and a surface-data read, an intentional missing-layer failure with state reconciliation, and actual Ask labels/unverified results on desktop and 390px layouts. Browser validation uses software WebGL; it makes no physical-GPU or terrain-quality claim. `scripts/test-embed-host.mjs` separately checks discovery/read receipts through the packaged embedded workspace.

With explicit permission for external inference, `CAPABILITY_LIVE=1` compares both configured providers against the #326 fixed-tool adapter. Only the synthetic fixture, capability schemas and resulting public viewer observations are sent; keys stay in Node. Every run reloads the scene. It checks selection, paused time, a surface read and the catalog's known 900,000 km viewpoint range, not just the model's reply. It records actual provider input/output/cache token counters, round trips, elapsed latency, reported model and reviewed estimated cost (null for unknown model pricing). Bounds: 20 rounds/run, 1,536 output tokens/round, a 300,000-processed-token process guard, a $1 estimated process guard and a 60-second per-call timeout. Guards are checked before a request; one in-flight request can overshoot. Reports default to `/tmp`; set `CAPABILITY_REPORT` explicitly to retain them. Smaller initial tool schemas do not establish lower total cost or latency.

Historical measurements and review evidence are in the
[discovery validation notes](validation/issue-328/discovery-history.md).
