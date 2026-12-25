<!-- Invented example for docs/development-workflow.md. The feature, results and files are not real. The gate's tests read this file. -->

## Summary

The body inspector now shows one-way light time to Earth, for eager and streamed catalogs.

## Work type

- Type: significant
- Reason: adds a scientific readout.
- Implementation issue: Refs #900

## Acceptance

| Criterion | Environment | Evidence type | Evidence | Result |
| --- | --- | --- | --- | --- |
| A1 CSPICE agreement | Node, `cassini-soi`, eager | Reference implementation | `light-time.integration.test.ts`: largest difference 0.2 microseconds. Shared inputs: both read the same SPK, so this says nothing about ephemeris error. | pass |
| A2 closed form | Node, no kernels | Analytic | `light-time.test.ts`, "one light-second" | pass |
| A3 eager and streamed | Node, both modes, one 2 h gap | Regression | `light-time-streamed.test.ts` | pass |
| A4 limits documented | Docs | Inspection | `docs/viewer-overview.md`, "Light time" | pass |
| A5 hosted catalog | Hosted viewer, `cassini-mission` | Demonstration | Open the hosted catalog after deployment and compare the row with A1's first epoch. | post-merge |

No observational evidence was used: nothing here was compared with tracking data.

## Test plan

- [x] `npm run build`, `npm run lint` and `npm test`
- [x] In the viewer: open `cassini-soi`, select Cassini, scrub through 2004-07-01.

## Screenshots / clips

Before: ![inspector without the row](https://example.com/before.png)
After: ![inspector with the row](https://example.com/after.png)

## Notes for reviewers

A5 needs the deployed site, so #900 stays open until it is confirmed there.

Handoff: the inspector has a light-time row. A1 to A4 are proven above, and A5 waits
for deployment. No decisions are left. To test, open `cassini-soi`, select Cassini and
scrub into the gap after 2004-07-01: the row should read "no data".
