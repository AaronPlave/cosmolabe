# Historical discovery validation

For current contracts see [capability discovery](../../discoverable-capabilities.md).

### Measured comparison (2026-11-01)

The [retained receipt](capability-comparison.json) records one final run per adapter/provider against the synthetic loaded-viewer fixture, using the real provider APIs and their reported cache counters. All four reached the required observed state. Cache warmth and model planning differ; these are smoke measurements, not a statistical benchmark.

| Provider / adapter | Starting input tokens | Total input tokens, including cache | Model rounds | Elapsed | Estimated USD |
| --- | ---: | ---: | ---: | ---: | ---: |
| Sonnet 5.5 / #326 fixed | 7,143 | 49,771 | 6 | 8.58 s | 0.03322 |
| Sonnet 5.5 / discovery | 3,319 | 106,505 | 11 | 17.02 s | 0.04953 |
| GPT-5.1 snapshot / #326 fixed | 3,153 | 36,313 | 10 | 9.89 s | unknown |
| GPT-5.1 snapshot / discovery | 1,754 | 42,248 | 10 | 9.65 s | unknown |

Ask therefore keeps fixed tools as its default. This synthetic-fixture table describes the original prompt at `72e4862`; see the real-mission follow-up below for the factored prompt and the development-only opt-in.

The fixed discovery schema reduces starting input by about 54% for Sonnet and 44% for GPT in this fixture. **Total input increased for both**, and Sonnet took more rounds, time and estimated cost. Discovery provides capability inspection and bounded schemas; this change does not establish overall inference savings. OpenAI reported `gpt-5.1-2025-11-13`, which has no exact reviewed price entry in the proxy, so no cost was guessed. Earlier experiments and the corrected state-based acceptance criterion are recorded in the receipt limitations.

Validation also passed 378 control/viewer/shell/proxy regression tests, the control suite's 169 tests after the final unknown-field hardening, package build and declaration checks, viewer/test/Svelte typechecks, lint and purity lint, the packaged consumer browser checks and 37 embedded-host checks. The broader package run passed 2,465 tests plus seven skips when excluding the separately checked GF reporting file. That unchanged file reproduced its existing timing failure at `packages/cspice-wasm/src/gf-reporting.test.ts:183` (23 other tests in that file passed); no GF code or expectation was changed.

### PR review follow-up

The Ask default was restored to the fixed adapter rather than spending additional provider tokens to justify discovery as the default. Discovery guidance now shares scientific/correctness rules with the fixed prompt without prescribing unavailable direct-tool calls; it asks for batched descriptions and reuse within a task. The real-mission follow-up below measures Ingenuity and MoonFall; broader navigation/mixed workflows and cheaper-model comparisons remain in #332. Discovery performance is not claimed improved.

Review validation covers successful writes with failed camera observation (the host result is preserved, the receipt is partial/unverified), fixed-mode host omissions, lookup counts, the default fixed Ask selection in two mock-transport rounds against the loaded viewer, and explicit discovery mode with an unverified grid result at desktop and 390px. These browser checks exercise the real viewer and local scripted responses, not provider inference.

### Real-mission release smoke (2026-11-01)

The [compact retained report](mission-smoke.json) records the regular viewer's development URL flag and real local proxy, with `claude-sonnet-5-5`, prompt caching enabled and one run per mode/task. Each run starts with fresh browser, scene and model history; provider cache warmth remains shared and fixed precedes discovery. Raw processed totals below include uncached input, cache reads/writes **and output**. The report retains these categories separately. Estimated USD is not actual billing.

| Task / mode | Model requests | Raw processed tokens | Elapsed | Estimated USD |
| --- | ---: | ---: | ---: | ---: |
| Ingenuity / fixed | 6 | 56,311 | 12.61 s | 0.02108 |
| Ingenuity / discovery | 10 | 108,856 | 20.93 s | 0.07160 |
| MoonFall / fixed | 4 | 39,210 | 9.53 s | 0.02297 |
| MoonFall / discovery | 7 | 71,502 | 12.82 s | 0.05354 |

All four reached the requested scene state: Flight 12 at its paused start (169.5 s catalog-estimated duration), tracking Ingenuity with the same final camera pose, or the synthetic MoonFall PSR landing waypoint, separate from Shackleton crater. Mars inventories contain four layers. MoonFall inventories show LOLA terrain, WAC/NAC imagery, configured/ready/loaded/drawn distinctions and unknown current-view coverage. The development indicator and actual offered schemas matched the URL, and the panel fit at 390px.

These state checks are **not full factual-answer acceptance**. Discovery marked Ingenuity framing partial because semantic readback is absent. MoonFall discovery recovered from one refused direct semantic-tool call. Its answer called withheld terrain attribution “not given”; fixed Ingenuity described layers as loading fine despite degraded fallback tiles, and neither Ingenuity answer reproduced full layer attributions. The compact report preserves these caveats rather than treating a successful final state as a perfect answer. Setup trials before this retained comparison failed before viewer writes and may have warmed cache. No model/default/routing changes follow from these single-run measurements; #332 owns further evaluation. Fixed Ask remains default.

Continuous timeline profiles (#359) map `AddProfile` / `ProfileConfig` / `ProfileRow` → `getProfileOptions`, `listProfiles`, `getProfile`, `getProfileValue`, `sampleProfileData`, `upsertProfile`, `removeProfile` on the same instance-bound `ViewerControl` → script verbs `upsertProfile` / `removeProfile` → `profiles.*` discovery for Ask and embedded hosts. These reversible visualization edits require no authoring confirmation. IDs and scene guards are shared with the native UI. `getProfile` distinguishes configuration from current mounted timeline presence and sampled trace visibility; absent integration or samples yields partial/unavailable, never a claim of visual success.

The four shipped quantities are range (center-to-center km), relative speed (km/s), signed range rate (km/s), and phase angle (degrees at the target, default illuminator Sun). Samples use the existing `Universe.absolutePositionOf` display path, independent of SPICE GF certification. Missing positions remain gaps. Range is not irregular-body altitude/clearance; sampled minima do not certify contact. Unsupported clearance must not silently become a profile or closest-approach search.

`profiles.getProfileValue` and `profiles.sampleProfileData` expose bounded exact evaluations of that same profile quantity and position provider. Interval reads return actual epochs, units, null gaps and approximate extrema among at most 32 returned samples. They do not interpolate, refine, certify global minima or solve physical clearance. Requested navigation uses existing time controls at the returned sample ET.
