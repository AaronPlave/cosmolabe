# Analysis context and configured items

Cosmolabe's analysis surfaces share one concrete context rather than keeping
their own observer/target selections, time windows, or playheads. The portable
model lives in `packages/core/src/geometry/analysis.ts`; the viewer's reactive
adapter lives in `apps/viewer/src/lib/analysis.svelte.ts`.

## Analysis context

`AnalysisContext` is a snapshot containing:

- bodies by semantic role (`observer`, `target`, `front`, `back`, and so on);
- the default reference frame and SPICE aberration correction;
- the analysis time window and current simulation time;
- derived scalar geometry quantities at known epochs; and
- geometry event results.

The viewer builds this snapshot with `analysisContext()`. Its time and window
come directly from viewer state, so the timeline, event finder, measurement
surfaces, and 3D presentation consume the same playhead and span. Core does not
own reactive state and does not depend on Svelte.

## Configured analysis items

`ConfiguredAnalysisItem` is a discriminated union with two deliberately
different members:

- `ConfiguredEventQuery` describes a discrete/interval search and resolves to
  the existing `EventQuery` calculation boundary.
- `ConfiguredContinuousProfile` describes a quantity to sample as a time
  series. It is not an event and does not manufacture event results.

Every item has a stable `id`, a label, `enabled` calculation state, and
`visible` presentation state. Those flags belong to the item rather than a
timeline lane, allowing multiple timeline and explorer consumers to use the
same configuration. Result `queryId` values use the configured item ID; result
IDs remain identities only within one execution.

Bodies, windows, frame, and aberration correction may be omitted from a
configured item. `resolveEventQuery()` and `resolveContinuousProfile()` apply
the active context defaults. Item values win role by role, so two items can
compare different targets while inheriting the same observer, or can replace
the relationship and time window entirely. This is the intended entry point
for eclipse/occultation work in #58 and profile sampling/rendering in #65.

## Viewer integration

The event finder's form is a draft until its search runs. Running it creates
the configured query (`ConfiguredEventQuery`), resolves it through the current
context, and stores results under its stable ID. From then on the form edits
that item in place. An open form never creates a search on its own, so zero
searches is a valid state. `ef.configuredId` is the query being edited (null
for a draft). The selection is a separate `(ef.selectedId, ef.selectedQueryId)`
pair, because result ids are unique only within a query. Opening another
search to edit therefore leaves the selection alone. Selecting a result
(`selectEvent`) does not switch the search being edited either: a mark click
inspects, and a lane-label click edits.

The selected event has a global inspector (`SelectedEventInspector.svelte`)
above the timeline, over the event's place on the track, so closing the Event
Finder does not hide it. By default it shows the event's name, key metric and
time. Details reveals roles, state and other measurements, from the same
`EventDetails.svelte` the Event Finder's selected row uses, so the two cannot
drift apart. It also has "Edit search" and a × that clears the selection
only; Escape clears it too. Its time is structured, not one wrapping run: the
start → end span (each timestamp kept whole), then the duration on its own
line, which is dropped once Details shows it.

The three event surfaces have different jobs:

- **Hover callout:** what am I pointing at?
- **3D annotation:** where is this event in the scene? It is kept to a title
  and at most one key fact (`eventSceneAnnotationLines`).
- **Selected-event inspector:** what have I selected, with its full detail and
  actions. It is hidden while the Event Finder is open on the
event's own search, whose selected row already shows it. Neither view
repeats the headline metric in the details.

The selected event is looked up among enabled searches' results
(`analysisContext().eventResults`), not only the timeline-visible ones. So the
two flags mean different things. `visible = false` hides a search from the
timeline, and its selected event (and the inspector) stay. `enabled = false`
removes it from the analysis, and a selection belonging to it is cleared.
"Fit selected" uses the same global selected event.

Active, selected and previewed stay distinct. Active events get no card. When
the timeline is collapsed and events are active, a small "N active" count sits
by the clock, and clicking it expands the timeline. The timeline reads
`visibleTimelineEvents()`, which includes results only for event-query items
that are both enabled and visible. Disabling or hiding one item does not alter
any other event or profile configuration.

Scene changes clear configured items and their derived data because their body
names, kernel coverage, and epochs belong to the previous catalog. Display and
analysis features can add items through `createConfiguredEventQuery()` or
`createConfiguredProfile()` without adding another global observer/target pair.

## Event lanes on the timeline

The collapsed timeline's transport track is an overview of every visible
event result: each configured query gets a sub-band a few pixels tall, so
overlapping results from different queries do not share pixels, and selected
or previewed results rise to full height. Past three families the overview
becomes a density instead. Expanding the timeline adds one lane per enabled
`event-query` item (`components/shell/EventLane.svelte`), above the profile
rows and on the same axis. A lane's eye toggle flips the item's shared
`visible` flag, so the track, the event finder and the lane agree; hidden lanes
stay listed, dimmed, so they can be shown again. Clicking a mark calls the same
`selectEvent` the track's marks use. Clicking the lane's label opens that
search in the Event Finder. The lane's readout is compact state at
the inspected instant: how many of its events are active (`activeEventsAtTime`),
or one active event's duration, or else the result count. It never shows an
event's name; the hover callout does that.

Several events can be active at once, and all of them are: the track, the lanes
and the event list mark every event the playhead is inside. Selection is
stronger than activity, and preview is temporary. `activeEventAtTime` (singular)
only picks one where only one fits, such as the scene's single explanatory
overlay.

Events speak one visual vocabulary on every surface: shape carries
temporality (an instant is a line, an interval a span), and colour carries kind
and occultation state (`data-ev-kind` / `data-ev-state` → `--ev` in `app.css`).
That includes the events drawn faintly behind profile traces. There, a
profile shows by default only the events between its own two bodies. A
selected or previewed event appears on every profile, so a profile never turns
into a barcode of every family.

A configured search is removed with `removeConfiguredQuery(id)`: from the
Event Finder's search list, or from the lane's hover controls. Removing a
search drops its item and cached results, which also removes its lane. It
clears a selection or preview of one of its results. If the search was being
edited, the form moves to a neighbouring search. When none is left, the form
keeps its settings as an unsaved draft. Searches are reordered among themselves with
`moveConfiguredEventQuery(id, delta)`, using the ↑ ↓ buttons on hover in the
search list; interleaved profile items keep their places. Search order is
lane order, overview band order and list order. On the timeline, a default
label's kind name is shortened ("Range", "Occultation"); the Event Finder keeps
the explicit names.

A selected result has a × that clears the selection without re-seeking.
Clicking the row again still re-focuses the event. Escape clears an event
selection before it closes any panel.

## Continuous profiles on the timeline

Profiles render as rows in the timeline's expanded depth (one
`ProfileRow.svelte` per item, placed by the dock's track model), by default in
the order of the `continuous-profile` items in `analysis.items`. A personal
timeline layout can reorder, hide or resize the rows without changing the
items (see [UI shell](ui-shell.md#timeline)).
Disabled items are not drawn; hidden ones stay listed, dimmed, with their eye
toggle. There is no built-in set: each row names its own `quantity` — `range`,
`relative-speed`, `range-rate` or `phase-angle` to start with
(`lib/profile-sampling.ts`) — and may pin any role or leave it to inherit the
shared relationship. Profile rows follow the event lanes directly, with a
slightly firmer rule at the boundary and no section row. "+ Profile"
(`AddProfile.svelte`) lives in the timeline header: under the transport
controls on a desktop, beside the clock on a phone. The popover on a row's
label configures, hides, moves or removes it (`updateConfiguredProfile()`,
`setConfiguredItemVisible()`, `moveConfiguredProfile()`,
`removeConfiguredItem()`).

Every row uses the same controls. The label opens it for editing, the eye
shows or hides it, and the trash removes it. A profile row also has
expand/collapse.

## Timeline presentation and interaction

On a desktop the expanded timeline is one three-column grid:

- **Label gutter:** what the row is.
- **Shared time axis:** how it varies.
- **Readout rail:** its value at the inspected time.

The transport takes two rows of the same columns. Row one holds the controls
over the gutter, the track as the axis column, and the clock heading the rail.
Row two holds "+ Profile" and the axis caption. Each row centres on its own
content, so the controls and clock line up with the track itself. The rows'
columns are the track's measured extent (`--tl-gutter`, `--tl-axis`), so every
row lines up with the track. A label reads `Distance · Earth → Mars`; units
belong to the values and scale labels, not the label. Rail values are
right-aligned under the clock in tabular mono, and switch to the ghost's value,
marked as a preview, while hovering. Readouts use the `--text-readout` token
(12 px); only the clock is sized up (13 px). Timeline text uses three type
roles only:
primary (`.tl-primary`), secondary (`.tl-secondary`) and numeric (`.tl-num`).
On a phone each row stacks (`.tl-row.stacked`). A header line holds the
label, readout and controls, and the plot below it takes the full width.
Nothing but time sits on the time canvas. Each plot draws its own ghost and
playhead lines (`PlotCursor.svelte`), so no line crosses a label or button.
The expanded phone transport is a header line (controls, clock, "+ Profile",
collapse) over a full-width track. The clock always keeps the date
(`clockLines`): it drops the time zone first, then the seconds, and only then
breaks onto two lines.

Rows own their height. A plot stretches to its grid cell rather than being
sized to 100 % of it, so an inset shrinks the plot inside the row instead of
pushing it into the next row. The timeline has one stacking order
(`--tl-z-*` in `app.css`): plots, then cursor lines, structural chrome (resize
edge, collapse tab), transient labels, and callouts. The event callout is
portalled to the page at viewport coordinates, so no clipping container (the
phone's rounded dock) can cut it off. Timeline marks carry no native `title`;
the callout names them, and `aria-label` keeps them accessible.

Event lanes are compact. A profile row has exactly two modes, set only by its
own expand toggle (`profileRowHeight`): normal (about 46 px, trace and value)
and expanded (about 116 px, with three labelled gridlines). How many profiles
exist never changes how a row is presented.

The analysis region's height has three states, remembered for the session
per layout:

- **Automatic (default):** it fits its rows up to about 38 % of the viewport,
  then scrolls.
- **Fit to content:** double-click the dock's top edge. The region is
  content-sized, capped only at the scene-preserving 58 % of the viewport, and
  keeps fitting as rows are added or removed.
- **Manual:** drag the top edge.

Collapse and expand are a drawer handle (about 36 × 13 px) centred on the
dock's top edge; the rest of that edge is the resize grip. A phone keeps a full-size
button instead. The track is one instrument with fixed geometry: the event
overview on top, and the mission minimap along its bottom (about a quarter
of the 20 px track).
Unzoomed, the minimap's viewport spans the full width; zoomed, it becomes a
draggable segment. Zooming changes what the track shows, never its layout.
Collapsed, the dock is a dense overview. It has less padding and no bound
labels, so the axis gets the width. Expanded, the window's bounds
and span sit in the caption row under the track, for example
`2030-10-14 · Full mission · 3.6 yr ▾ · 2034-05-29`, and the clock is one
line at the head of the rail.

The dock is one interaction plane (`timelineSurface` in `lib/timeline.svelte.ts`),
not a set of per-row handlers. The pointer belongs to the shared axis, so the
same hovered instant (`timeline.hoverEt`) holds while the pointer moves from
the track down through the lanes, and the wheel zooms about the pointer
anywhere over the axis. The row under the pointer (`timeline.hoverRow`) is
tracked separately. It only changes local emphasis (the inspected row's trace,
value dot and a small value tip) and which events a hover snaps to. The dock
draws one ghost line and one playhead through every row. A playhead outside
the zoomed window is not drawn anywhere, rather than pinned to an edge.

Cursor state comes from the surface as `data-tl-cursor` on the dock
(`playhead`, `scrub`, `pan`). Every plot reads it, so it overrides the plots'
own crosshair.

Each surface has one job:

- **Transport track:** scrubs.
- **The axis column:** a click seeks, and a drag pans the view. This covers
  the plots and the gaps and padding between rows alike. Only explicit chrome
  opts out (`isTimelineControl`): a control, or anything marked
  `data-tl-no-axis`, such as row labels, the readout rail, a phone row's
  header line, and the transport track, which scrubs on its own. A plot
  inside opted-out chrome (`data-tl-plot`) opts back in. The playhead cursor
  follows the same rule, so it shows in the gaps too.
- **Event marks in a lane (`data-tl-event-mark`):** selectable data on that
  same axis. A press waits for intent: released within the slop it selects,
  and moved past it, it pans (or scrubs, from the playhead). The click after
  that drag is swallowed, so it does not also select. Row controls inside a
  plot are left to themselves.
- **Playhead:** a drag that starts on it scrubs. It is a thin line with a
  ~14 px grab target.
- **Wheel:** a sideways or Shift wheel pans; a plain wheel zooms.
- **Minimap strip along the track's bottom:** a neutral viewport that can be
  dragged to pan while zoomed.
- **Touch:** a horizontal drag pans, a vertical one scrolls the lane region,
  and a tap seeks.

Hover previews and click selects, on every surface:

- **Timeline hover:** hovering an event on the track, a lane or a profile span
  previews it (`timeline.previewEventId`, an `eventKey` that includes the
  query), whether snapped to an edge or anywhere inside an interval. It shows a
  callout with the scene callouts' copy (`eventCalloutLines`) and previews the
  event in the scene through `previewEvent`. The callout is brief and
  transient: name, key metric, time or duration, each on its own line that
  wraps rather than ellipsizes. It sizes to its content, capped at
  `min(420px, 100vw − 16px)`, is clamped to the viewport by its measured
  width, and drops below the row when there is no room above.
- **Previews from elsewhere:** a preview started in the Event Finder's list or
  in the scene highlights the timeline's marks. It also puts the ghost on the
  event (`timeline.linkedEt`), so the profiles read out there.

The range control offers Fit results, Fit selected and Fit mission. Jumping the
playhead (`setTime`) keeps the zoom.

Sampling is a display sampling of `Universe.absolutePositionOf` across the
visible window, about one sample per pixel (capped at 1600), and is unrelated to any
geometry-finder step. It needs no SPICE kernels, so profiles work on Keplerian,
TLE and sampled-trajectory catalogs. Readouts are computed exactly at the
hovered or current instant rather than read off the nearest sample. The
cursor's dot is placed by interpolating the drawn series
(`seriesValueAt`), so it always sits on the visible line, even where the
display sampling smooths a fast oscillation.

## Surface point → target geometry

The pinned **Point Probe** inspector has a **Target** selector (default the
Sun; any other loaded body or spacecraft except the point's own body and
barycenters). For the current mission time it shows the target's geometric
**center elevation**, **azimuth** and **slant range** from the pinned physical
point, recomputed as time seeks or plays and unchanged by camera motion. For
the Sun only it adds **local solar time** and **hour angle**. *Save direction to
…* adds a saved Reference Geometry direction measurement from the point to the
target and opens Measure (it persists until removed there). The readout also
refreshes at a paused epoch when kernels, host mission state, streamed kernel
residency or the catalog change.
The calculation is `surfacePointTargetGeometry` in
`packages/core/src/geometry/surface-target.ts`; it is target-agnostic and takes
a `SurfacePoint` or a saved surface-point endpoint, so other features can reuse
it.

- **Observer and epoch**: the point's stored body-fixed position in its declared
  frame (e.g. `MOON_ME_DE421`), the target's center, the body's center and
  orientation, all at one epoch. Never center-to-center: a nearby target shows
  its parallax at the surface. Geometric (`NONE`): no light-time or stellar
  aberration correction; the one-way light time is reported for reference.
- **Local up** is the normal of the point's declared reference shape: the
  ellipsoid normal at the point's foot (planetodetic up) or the sphere's radial
  normal. A point with no reference shape (a DSK plate surface) uses radial up
  and says so. Rendered terrain or mesh normals never define the horizon. Deep
  inside an ellipsoid on the center plane of its shortest axis the nearest
  surface point is not unique; up is then reported undefined, never radial.
- **Azimuth** is degrees clockwise from local north toward east, [0, 360).
  East = pole × up, north = up × east. Exactly at a pole, east is taken 90° east
  of the point's stored longitude meridian and north = up × east; the inspector
  names the meridians azimuth 0° and 90° point along. Within 0.01° of a pole
  (but not on it) the azimuth is flagged as position-sensitive. Within 0.01° of
  the zenith or nadir it is marked unstable, and exactly there undefined.
- **Elevation 0° is the reference tangent plane, not visibility.** No terrain
  or ridge masking, refraction or link budget is applied. When the target's
  disc straddles the plane while its center is above or below it, the
  inspector says so (from the mean-radius disc, labelled approximate for a
  nonspherical target).
- **Local solar time** is 12:00 when the Sun's center crosses the local
  meridian, from planetocentric longitudes as SPICE `ET2LST` computes it. Its
  sign follows the body's sidereal spin about its +Z pole (from the frame's own
  orientation 60 s either side), never the Sun's instantaneous apparent motion:
  on a prograde body it is exactly `ET2LST`; on a retrograde one the hour angle
  is mirrored so time runs forward. Where apparent solar motion reverses
  (Mercury near perihelion) local time runs backward continuously rather than
  switching convention. It is undefined, with the reason shown, at a pole, for
  a non-rotating frame, or when the spin sense cannot be determined.
- **Provenance and availability**: the Details section names the frame and the
  path that actually oriented it. A SPICE-driven body is evaluated with `pxform`
  directly: its display fallback (rest-pose) frame is never used, and a declared
  CK coverage gap is unavailable. A catalog rotation model is labelled as such;
  other frames are asked of SPICE first and only then answered by a built-in
  analytic model (ITRF from IAU-76/80, labelled "analytic … (no SPICE)") or a
  declared frame. A missing body, target
  state, body orientation (e.g. outside a PCK/CK), or a site that coincides with
  the target is reported as unavailable with its reason; nothing falls back to
  a held state or the body center.

Validation: `surface-target.test.ts` (closed-form fixtures: signs, wrap,
zenith/nadir, poles, ellipsoid vs radial up, parallax, retrograde Sun) and
`surface-target-spice.test.ts` (DE440s, DE421 lunar frames, LRO, PCK00011:
Moon equator and Shackleton → Sun/Earth/LRO vs independent `spkpos` + a
latitude/longitude ENU, local solar time vs `ET2LST`, a Jezero → areostationary
relay case on the Mars ellipsoid, and unavailable coverage).

### Surface-site events and elevation profile

The Event Finder has three **site-analysis** kinds that take a portable
surface-site endpoint (`params.site`, `{kind:'surface-point',version:1,point}`)
instead of an observer body. A site is picked on the surface (*Pick on
surface*, a one-shot surface pick that never touches the Point Probe pin and
ends on its click, Esc, or any change of search or scene), taken from the
pinned Point Probe point, or typed as
coordinates (body, latitude, east longitude, height above the reference
shape). Links, the control API and searches all parse it with the one
surface-point contract (`parseSurfacePointEndpoint`, plus `parseSurfaceSite`:
a declared body-fixed frame, never an inertial one). While its search is open
the site is marked in the scene at its stored body-fixed anchor (a hollow
diamond in the probe colour), never re-seated to rendered terrain and
independent of the probe pin; *Frame*, *Inspect* (pins exactly the stored
site in Point Probe) and a marker toggle sit beside it. The marker is hidden
behind surface that stands in front of it (its own surface is anything within
2% of the body's smallest radius, 10 m to 15 km, so a far-side site on a small
body is hidden). A site stated in another body-fixed frame of its body is
mapped into the drawn frame; one whose frame does not turn with the body is
not marked, and the field says why.

Site searches are always geometric (`NONE`): the kinds declare it as their
only correction, so an omitted correction never inherits the analysis
context's `LT+S`, links and the control API record `NONE`, and an explicit
other correction is rejected.

In the Event Finder these kinds appear under the user-facing families: the
**Distance / close approach** form (From: body center or surface site;
Distance: center to center, or slant range / ground track; Find: closest,
farthest, within, beyond or exactly) selects one of
`closest-approach`, `distance-range`, `site-closest-approach` and `site-range`,
**Horizon crossing** is `site-horizon`, and **Angular separation** and
**Phase angle** are `angular-separation` and `phase-angle`. Kinds, queries and
links are unchanged.

SPICE GF cannot use a surface site as an observer, so these run a bounded
scalar search in `packages/core/src/geometry/scalar-search.ts`: the window is
sampled at the query step, sign changes and extrema are bracketed, and each is
refined to the time tolerance (default 0.01 s; *More options*). A sample
exactly at the level is the crossing (or, between samples on the same side, a
touch); a turning point that crosses is always two crossings. Refinement never
guesses: if it runs into missing data between two samples, or the evaluation
budget runs out, the step(s) around it become a reported gap that splits the
interval, and faults are reported after refinement. As with any step-sampled
search, a crossing pair or extremum entirely between two samples can be missed,
and so can a gap shorter than a step that no refinement touches: use a step
shorter than the shortest event of interest. Window extremes come from refined
turning points as well as samples, so a short pass between samples keeps its
refined peak. Overlapping failures (a hidden gap and a budget stop over the
same samples) are merged before the stretch is split, so neither hides the
other. A search that found events but could not search all of its window
keeps that with its results: the Event Finder shows one *Incomplete* status
with the unsearched stretches on demand, also after switching searches, and
`getEventResultPage` returns `searched: { complete, gaps }`. The same holds
when nothing matched: if part of the window was searched, the result is "no
matching events where the window could be searched" with the same
*Incomplete* status (kept with the run, `no-results` with
`searched.complete: false` in the control API); only a window that could not be
searched at all is a failed search. The form shows one short cue for what is
measured (*Geometric · reference horizon*, or geometric positions with no
light-time correction for distances), limb options are marked approximate for
a nonspherical target, and the longer caveats are under the kind's help.

A search evaluates at most 500,000 epochs. Before any evaluation, a window and
step whose survey alone would need more than 80% of that is refused with the
estimated sample count and the shortest round step that fits (a 13-year
mission at 60 s needs about 6.8 million samples; 1,200 s fits). The Event
Finder shows the estimate under the step and the same message in place of
Search. Refinement is affordable at that scale: every bracket is refined
concurrently, so a batched host (the streamed worker) evaluates one iteration
of all of them in one round trip, and brackets are grouped by working set so
each set is loaded once per iteration rather than once per evaluation. Event
metrics (azimuths, ranges) are read in one batch per result.
A working set is always furnished exactly as budgeted, a site frame's CKs
included (they are resolved before rotations are partitioned); a stretch whose
working set exceeds the budget on its own is refused with the reason. A
spent budget is reported as the stretches it left, so an empty partial run is
still an answer.
`streamed-site-cassini.integration.test.ts` runs the production path (plan,
GeometrySearchWorker and the real SPICE worker code) on the repository's real
Cassini SOI kernels and compares horizon, closest-approach and range results
and the elevation profile with an independent SPICE search, across a
working-set seam and the kernels' real coverage edges, with cancel and restart;
`scripts/check-cassini-site-analysis.mjs` does the same in the viewer on the
production manifest.
`COSMOLABE_BENCH=1 npx vitest run src/lib/streamed-site-analysis.test.ts -t benchmark`
(in `apps/viewer`) reports samples, worker batches, working sets and time for a
13-year coarse pass and a 1,000-day multi-chunk search.

**Streamed mission catalogs** (e.g. Cassini Full Mission) run site searches
and site elevation profiles on the mission's kernel manifest, not on the
playback slice (#471). The same analysis worker and working-set plan the
streamed GF searches use (`streamed-analysis.ts`) supplies the target's
geometric J2000 state relative to the site's body and, for a SPICE-driven
site frame, the frame's orientation (`pxform`), in batches and chunk by chunk
(`streamed-site-analysis.ts`); a catalog rotation model is evaluated locally.
`sampledSiteAnalysis` composes them into exactly the readout's geometry, so a
result does not depend on the playhead or on what playback has resident, and
an epoch no furnished kernel covers stays a reported gap. Searches are
cancellable and budgeted as on any scene; the window must lie inside the
manifest's position coverage. The site's body and the target must be SPICE
bodies of the catalog; otherwise the Event Finder, control API and profile
rows say why. A site frame defined through a CK brings that CK's structures,
and only those, into each working set, read from the manifest's frame kernels
(`frame-dependencies.ts`); a frame that needs no kernels is evaluated without
the playback SPICE. As for other streamed profiles, direct `sampleProfileData`
and `getProfileValue` reads return `status: 'unsupported'` with
`unsupported.reason: 'streamed-catalog'`; the timeline row samples in the
worker. The live Point Probe readout is unchanged.

A site's frame must belong to its body: before a site search runs (and before
a site profile is plotted or read) the rotation from the site frame to the
body's own body-fixed frame is checked an hour apart at several epochs in the
window, from the scene or, when streamed, from the manifest samples. A frame
that does not turn with the body (another body's frame, an inertial frame) is
refused with the reason (`invalid-params`; profile reads give
`unsupported.reason: 'site-frame'`). Epochs where either frame cannot be
oriented are skipped, so a coverage gap never refuses a valid site. When no
epoch could be compared, a site frame nothing can orient is a genuine gap,
but one that can be oriented while the body's frame never can is refused as
unknown. A TK chain from the site's frame to the body's in the manifest's
frame kernels is fixed by definition and accepted. Streamed checks and
searches furnish the CKs of both frames (CK segments are taken to be relative
to an inertial frame, as almost all are).

- **Horizon crossing** (`site-horizon`): intervals when the target's center,
  upper limb (first/last contact) or lower limb is above or below the
  reference horizon, the same elevation the inspector shows. Each interval says
  whether it began and ended at a crossing, the search window or a gap in the
  data, and carries its duration, max/min elevation and rise/set azimuth. A
  tangency that never crosses is reported as a grazing instant; a window with
  no crossing reports the condition it stays in. Limbs use the mean radius
  (approximate for nonspherical targets). Geometric: no refraction, terrain
  masking or light time.
- **Closest approach** (`site-closest-approach`): every local minimum (each
  pass) or the overall minimum (labelled best over searched coverage when the
  window has gaps) of the **slant range** (site → target center) or
  the **ground-track distance** (geodesic on the site body's reference
  ellipsoid between the site and the target's sub-point: the nearest point
  on the ellipsoid, i.e. geodetic nadir). An optional maximum distance filters
  the passes. Each event also reports elevation and the target's height above
  the reference. Ground track needs a sphere or spheroid (Karney's inverse
  geodesic, GeographicLib, so it is defined at and near the antipode too); on a
  triaxial or plate shape it is unavailable and shown so before a search.
- **Distance threshold** (`site-range`): intervals when the slant range (or
  ground-track distance) is below or above a distance, with min/max range; a
  touch is an instant. **Exactly** (`relation: '='`) gives the instants the
  distance crosses the threshold (`state: approaching` or `receding`) or
  touches it (`touch`), as for a body pair. Refinement failures are settled
  into reported gaps first, and a distance equal to the threshold over several
  samples is one `at-threshold` interval.

Missing body orientation or target state inside the window is reported as an
unavailable gap with its time range and never bridged; the search budget and
cancellation are honored. *Save site → target segment* on a selected event
adds the site → target direction to Reference Geometry.

**Plot elevation on timeline** in the inspector adds a **Site elevation**
profile (`site-elevation`, °, `profile.site` in links and the control API) for
the pinned point and target, sampled with the same geometry as the readout.
Each site has its own profile (keyed by body, frame, position, height and
datum, and labelled with the site).

Validation: `scalar-search.test.ts` (exact sample and window-edge roots,
exact touches, crossings within the touch tolerance, gaps found only while
refining, budget exhaustion during survey and refinement, overlapping
unresolved brackets, short-pass extremes, batched asynchronous surveys),
`sampled-site-analysis.test.ts` and `streamed-site-analysis.test.ts` (sampled
geometry equals the readout; a Titan-site → Cassini search across several
manifest working sets matches a scene holding every kernel, events, gaps and
elevation profile alike, whatever playback has resident),
`site-events.test.ts` (closed-form sunrise/sunset with surface
parallax, polar day, limb vs center, window and gap boundaries, grazing,
orbiting passes, thresholds, a sub-step gap that splits a pass, triaxial
refusal, cancellation, rotating site) and
`site-events-spice.test.ts` (LRO passes over Shackleton and threshold windows
vs dense independent sampling, lunar sunrise, Earth never setting at the
south pole with the LRO SPK edge found as a gap, and Jezero → Mars relay).

## Reference geometry

Velocity vectors, frame axes and angles between directions are spatial
relationships, alongside the distance, direction and angle measurements, in the
viewer’s **Reference Geometry** tool ("Geometry" on the tool rail). They
share one semantic model (`packages/core/src/geometry/spatial-relationships.ts`),
one renderer (`SpatialRelationshipLayer`) and one viewer item list, so they have
the same hover, selection, visibility, callouts and URL sharing as measurements.
Renderers draw what `resolveSpatialRelationship` returns; nothing analytical is
computed in Three.js.

- **Velocity** is the inertial (scene-frame) velocity of an endpoint relative to
  another, as the central difference (±0.5 s) of their resolved positions. The
  reference defaults to an entity's central body at the current time, or a
  surface point's own body, so a surface point's velocity includes its body's
  rotation. A coordinate with no reference is relative to the scene origin. At
  an ephemeris coverage edge, where only one neighbour resolves, it uses a
  one-sided difference instead, so any epoch with a state has a velocity. The
  readout gives the speed; the arrow has a bounded on-screen length that shows
  direction, not magnitude, and a double-chevron head that tells it apart from a
  direction's cone without relying on color.
- **Axes** are any frame the frame registry resolves (inertial, `IAU_<BODY>`,
  catalog-declared, or a furnished SPICE/CK frame) drawn at any endpoint. A
  body's own axes are `IAU_<BODY>` at the body, which the registry resolves
  through the body's rotation model, the composition its mesh and the global
  Axes display use. Both are also the same length, `BodyMesh.axesLengthKm()`
  (twice the effective display radius, a loaded model's when there is one),
  with a 64 px minimum for the analytical axes. They follow the same red X /
  green Y / blue Z convention, with backed letters fixed just beyond each
  visible tip along its projected axis. Overlaps are allowed. Axes use a neutral
  callout color and do not consume a preset color. Frames are chosen from a
  searchable list of inertial, catalog-attitude and furnished mission frames;
  unavailable options are disabled. A frame that does not resolve cannot be added; the panel
  says whether no such frame exists or it has no orientation at this time (a
  CK frame outside its coverage).
- **Angle between directions** compares two operands (a direction, a velocity,
  or one frame axis) at the first operand's origin. Operands are copied from
  displayed items, so an angle survives deleting them.

The renderer passes one `SpatialResolutionCache` to every resolution in a
frame, so overlays that share bodies, a velocity's three epochs and an angle's
operands resolve each position once. With the Cassini SOI kernels, ten
distinct SPICE-backed overlays take about 0.5 ms a frame with it (2–3 ms
without); `reference-geometry-spice.test.ts` guards against regressions.

Callers ask for meaning rather than geometry with `referenceRelationship`
(core), which turns a request such as `{ kind: 'velocity', object: 'ISS' }`,
`{ kind: 'sunDirection', object }`, `{ kind: 'frameAxes', frame, origin }` or
`{ kind: 'bodyAxes', object }` into a relationship. The viewer's `showReference`
adds the result as a selected item; the command palette uses it for the tracked
body's velocity, Sun direction and body axes.

Not covered yet: temporary hover-driven preview overlays for event and
observation tools, instrument boresights as named presets (a boresight is
already a frame axis of the instrument frame), state-dependent frames (LVLH,
RIC), body-fixed (ground-relative) velocity, and planes.
