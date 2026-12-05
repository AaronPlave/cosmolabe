# Body selection and explicit inspection (#414)

Run the viewer on port 5188, then:

```sh
CL_CHROMIUM=/usr/bin/chromium node scripts/test-body-interaction.mjs
npm test -- apps/viewer/src/lib/__tests__/body-info.test.ts packages/three/src/__tests__/geographic-interaction.test.ts apps/viewer/src/lib/__tests__/viewer-control.test.ts
```

The browser check drives real canvas clicks, a returning mouse drag, touch tap,
returning touch drag, multiple contacts and touch cancellation. It checks immediate
selection without Body Info, a single semantic click per tap, explicit opening,
and Escape preserving selection in desktop and compact presentations. It uses the
illustrative Mars/Moon catalog with geographic names disabled during body picking.

Unit checks cover panel visibility independence and tracked-body fallback,
programmatic control, empty-space deselection with probe isolation, globe hover
suppression, and annotation/measurement/geographic picking precedence.

These are focused smoke checks, not a full mission-catalog or terrain survey.

## PR feedback follow-up

The browser smoke now checks actual inspector content and window identity across
empty-space deselection and another body selection, minimized restoration, compact
sheet switching, close-with-selection, and Escape deselection with inspection closed.
Selection and host/analysis highlights own persistent emphasis separately from
pointer hover; glyph tests verify selection precedence over tracking.

The reference-host acceptance suite opens inspection explicitly for availability,
backfill and source-replacement checks. It checks that closing keeps selection,
Escape clears selection back to the host, and explicit host deselection synchronizes.
Resize assertions wait for observed layout rather than a fixed rendering delay.

```sh
npm run build:embed
CL_CHROMIUM=/usr/bin/chromium node scripts/test-embed-host.mjs
```
