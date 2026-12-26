<!-- Invented example for docs/development-workflow.md. The feature, results and files are not real. The gate's tests read this file. -->

## Outcome

A person can read the one-way light time from a spacecraft to Earth in the body inspector, at any time the catalog covers.

## Current state

The inspector shows range only. `StateProvider` already returns light-time corrected states, so no new SPICE call is needed.

## Scope

- Add a light-time row to the body inspector, with its correction named.
- Support eager and streamed catalogs, and say "no data" in a coverage gap.

## Acceptance

- [ ] A1: Light time agrees with CSPICE `spkezr` (CN) to 1 microsecond at 50 epochs.
- [ ] A2: For a fixed 299,792.458 km separation the row reads 1.000 s.
- [ ] A3: Eager and streamed catalogs give the same value, and a gap reads "no data".
- [ ] A4: The guide says what the number does not include.
- [ ] A5: The hosted Cassini catalog shows the row. (post-merge)

## Non-goals

- Round-trip light time, media delays or station geometry.

## Assessment

- Product: anyone who has to relate spacecraft time to receipt on Earth.
- Scientific validity: applies, see Scientific basis.
- Architecture: N/A, reuses the existing `StateProvider` contract without changes.
- UX: one row in an existing panel; no new control.
- Performance and resources: one extra state lookup per displayed frame, within the existing 1 ms inspector budget.
- Compatibility: eager and streamed catalogs, standalone and embedded viewer.
- Validation: CSPICE comparison, a closed-form case, and a viewer scenario.
- Direction approval: Not required: one row in an established layout.
- Open decisions: None

## Scientific basis

- Frames: J2000 for both states; light time does not depend on the choice.
- Epochs and conventions: reception time at Earth's center, TDB, converged Newtonian (CN).
- Sources: the catalog's own SPK files.
- Tolerances: 1 microsecond required. That is agreement with CSPICE, not accuracy of the ephemeris.
- Coverage and conflicts: outside SPK coverage the row reads "no data"; file order decides overlaps as in SPICE.
- Supported claim: geometric light time implied by the loaded ephemeris. No claim about measured signal delay.

## Issue relationships

- Parent issue: None
- Blocked by: None
- Related (not blockers): None
