# Geometry / event finder model

Event queries can be used directly by calculation-only consumers. Viewer
surfaces that need durable identity, enable/visibility state, or shared context
wrap them as configured analysis items; see [Analysis context and configured
items](./analysis-context.md).

Every geometry search in Cosmolabe — closest approach, range thresholds,
occultations, eclipses, FOV access, phase angle, latitude crossings — is
expressed as one **query** type and answered with one **event** type. Adding a
new kind of search is a bounded change: a kind definition, and nothing else.
It does not bring its own results list, timeline overlay, selection plumbing,
or 3D wiring.

The model lives in `@cosmolabe/core` under `src/geometry/events/` and is
re-exported from the package root.

## The pieces

| Piece | Responsibility |
| --- | --- |
| `EventQuery` | What to search for: kind, bodies by role, time window, step, aberration correction, kind-specific `params`. |
| `GeometryEvent` | What was found: an `InstantEvent` or an `IntervalEvent`, carrying the bodies involved, a label, and display `metrics`. |
| `EventKind` | How one kind of search maps its roles and params onto GF calls and events. The only per-kind code. |
| `closestApproachKind`, `distanceRangeKind`, `occultationKind`, `angularSeparationKind`, `phaseAngleKind` | The SPICE kinds that ship today, over `gfdist`, `gfoclt`, `gfsep` and `gfpa`. |
| `EventKindRegistry` | The set of searches the application offers. Drives the "what can I search for?" picker. |
| `EventSearch` | Validates, applies kind defaults, dispatches, sorts, and converts thrown errors into structured faults. |
| `GeometryFinderProvider` | The boundary to SPICE GF. Above it is Cosmolabe's; below it is CSPICE's. |
| `focus.ts` | Turns a selected event into simulation time + bodies to identify, plus the timeline's span/culling predicates. |

## Instants and intervals

`GeometryEvent` is a discriminated union on `temporality`. A closest approach
is an instant; an occultation is an interval. Code that does not care about the
difference uses the accessors rather than branching:

```ts
eventStart(event); eventEnd(event); eventDuration(event); eventMidpoint(event);
compareEvents(a, b);   // chronological, handles a mixed list
```

## Roles, not positional bodies

Bodies are assigned to shared **roles** — `observer`, `target`, `front`,
`back`, `center`, `illuminator`, `secondary` — rather than to per-kind field
names. A kind declares the roles it consumes and how to label them:

```ts
roles: [
  { role: 'observer', label: 'Observer' },
  { role: 'front',    label: 'Occulting body' },
  { role: 'back',     label: 'Occulted body' },
]
```

A UI that can render a picker for a role list can configure *any* kind, which
is what keeps the configuration UI from going event-type-specific. Roles may be
optional (`required: false`) and may carry a `default`.

`EVENT_ROLES` fixes the canonical order of the roles, and is the single source
of truth for both the `EventRole` union and anything role-ordered — notably
`eventBodies`, whose output drives 3D highlighting. Ordering by a participant
object's own key order would make highlighting depend on how that object
happened to be built.

## Params, declared the same way

Roles cover *which bodies*; `EventKind.params` covers everything else a kind
needs — a threshold, a relation, a scope — declared as `EventParamSpec`s rather
than left as an opaque bag:

```ts
params: [
  { kind: 'choice', key: 'relation', label: 'Condition', default: '<',
    options: [{ value: '<', label: 'Closer than' }, { value: '>', label: 'Farther than' }] },
  { kind: 'number', key: 'distanceKm', label: 'Distance', unit: 'km', default: 1_000_000 },
]
```

That is what lets one configuration form drive every kind: a UI that renders a
body picker per role and one input per param can configure a kind it has never
heard of, which is the same bargain the role list makes. `EventSearch` fills in
the declared defaults before `run` and before the kind's own `validate`, so a
query that carries no params at all still runs the kind's intended search, and
adding a parameter does not invalidate queries written before it existed.
`defaultParams(kind)` is the same set, for seeding a form.

Values themselves are still the kind's business: `validate` is where a
threshold is checked for sign and a relation for membership.

A kind also carries a one-sentence `description`, for the same reason: "distance
/ range" does not explain itself from its label, and a UI cannot write the
sentence for a kind it has never heard of.

Which body a user *means* by "this event" is also a property of the kind, not
of the model — an occultation is about the occulted body, an access window
about the observer. A kind declares that once as `primaryRole`, and
`EventSearch` stamps it onto every event the kind returns that does not name
its own. `focusForEvent` only falls back to a built-in role preference for
events where neither said.

## Faults vs. no results

"We looked and found nothing" and "we could not look" are different answers and
callers should show them differently:

```ts
const result = await search.run(query);
if (!result.ok)          showFault(result.fault);       // invalid-window, missing-body, provider-error…
else if (!result.events.length) showEmptyState(query);  // the search ran; nothing matched
```

`EventSearch` applies the shared checks — known kind, required roles filled, a
finite forward window, a finite positive step — so a kind's own `validate` only
handles its `params`. `missing-body` faults carry the `role`, so a picker can
point at the offending field.

The step check is deliberately weak. A GF step is a sampling step, not a span
the confinement window has to contain: GF samples the window's endpoints, so a
step longer than the window still resolves a condition that changes across it,
coarsely. Rejecting those would block legitimate searches over short analysis
windows. A kind whose geometry needs a tighter step enforces that in its own
`validate`.

What the step does govern is *completeness*, not validity: an event that both
begins and ends between two samples is missed, so a step below the duration of
the briefest event of interest is how you avoid missing events. That is a
choice the caller makes, not a constraint the model enforces.

## Timeline and 3D integration

Selecting an event always does the same two things: move simulation time, and
make the bodies involved identifiable in the 3D view. That is expressed as pure
functions over the model, so `@cosmolabe/core` stays UI-free:

```ts
const focus = focusForEvent(event, 'start');  // 'start' | 'end' | 'middle'
applyEventFocus(focus, {
  setTime: (et) => viewerState.setTime(et),
  selectBody: (name) => viewerState.selectBody(name),
  highlightBodies: (names) => /* … */,
});
```

`focusForEvent` resolves the `primary` body to select from the event's
`primaryRole`, and hands intervals back their full span so a timeline can frame
the event rather than merely seeking to it. `EventFocusTarget`'s optional
members mean a host with no highlight channel still gets time and selection
sync.

For drawing, `eventTimelineSpan(event, minWidth)` widens instants and very
brief intervals so they stay clickable at a coarse zoom, `eventOverlaps` is the
culling predicate, and `eventNearest` answers "what is happening now?".

The viewer draws interval results as selectable spans on that shared axis. A
selected solar eclipse uses the renderer's existing analytical eclipse-shadow
system for surface lighting and adds an explanatory observer sightline plus
spherical-body umbra/penumbra tangent boundaries. GFOCLT remains authoritative
for the event and its ellipsoid-based classification; the overlay is exact for
spheres and an explanatory approximation for oblate bodies. A non-solar
occultation draws the foreground body's observer-relative apparent tangent cone
instead of incorrectly presenting the alignment as a physical shadow. The
volumes use translucent surfaces, smooth boundary rings, and sparse tangent
guides; they remain to scale, so the penumbra can legitimately sit almost on
the umbra when the observer is close to an occulter far from the Sun. This is
selected-event geometry, not a persistent shadow-display mode: the selection
remains intact when the user scrubs elsewhere, but its overlay is visible only
while the playhead is inside that event's interval. Enabled cached occultation
results also become the active overlay automatically when playback or scrubbing
enters their interval. Selection remains navigation/detail state and only
breaks ties if active intervals overlap; it is not a visibility gate.

For a non-solar occultation, the tangent construction begins at the observer
because apparent size is viewpoint-dependent. Only the guide rays occupy the
observer-to-foreground span; the shaded occulted region begins at the
foreground body's exact tangency ring and continues toward the hidden
background body. Umbra and penumbra colors describe those physical regions and
do not change with the selected event's partial/full/annular classification.

## The SPICE boundary

`GeometryFinderProvider` exposes `gfdist`, `gfsep`, `gfoclt`, `gfposc`, an
optional `gfpa`, and three optional non-GF members, `range`, `altitude` and
`angle`.
Kinds compose these; they never reimplement the geometry. The signatures mirror
CSPICE's `gf*_c` routines, so a synchronous `Spice` instance satisfies the
interface structurally with no adapter. The worker-backed
`@cosmolabe/cspice-wasm` engine answers asynchronously and takes scalar bounds
instead of a confinement window, so it is bridged:

```ts
const provider = cspiceWasmGeometryFinder(engine);
```

That bridge searches each confinement window independently, so adjacent
intervals are not coalesced the way native GF window arithmetic would.

`range` is the exception to "GF only", and it exists because GF answers *when* a
condition held and never *how far*: the distance at a closest approach — the
number the result is actually about — is one `spkpos` away and nowhere in a
`gf*` result. Providers that can do that lookup expose it; kinds annotate their
events with it when present and omit the metric when absent, so a provider
without it still searches. `cspiceWasmGeometryFinder` wires it up when the
engine offers `spkpos`, and the viewer's adapter measures it with SPICE's own
`vnorm`.

`altitude` is the same exception for the surface: a flyby is quoted by how high
above the target it passed ("640 km above Europa"), not by centre-to-centre
range. It is SPICE's surface geometry rather than a projection done in
TypeScript — `spiceAltitude` (`@cosmolabe/three`) asks `subpnt` for the
`NEAR POINT/ELLIPSOID` on the target's `IAU_<NAME>` frame and reports the length
of the observer→surface vector, so the triaxial ellipsoid is the one the
furnished PCK's `RADII` define. A target with no `RADII` (a spacecraft, a
barycentre) answers `NaN`: it has no shape, and its events carry range only. The
viewer's main-thread adapter and the geometry worker both call `spiceAltitude`,
so the two paths answer identically.

### SPICE-free catalogs

Event search is a SPICE feature, deliberately. Every kind is a composition of GF
calls, and GF sees only what the furnished kernels describe; a catalog that
declares no `spiceKernels` anywhere in its `require` graph moves its bodies on
Keplerian, TLE or analytic models SPICE cannot see. Rather than fall back to a
sampled search there — which would make the accuracy of "closest approach"
depend silently on which catalog is open — the event finder says up front that
it cannot search, with a fault of code `unavailable`, and disables the search.
The measure tool's sampled close-approach detector, the one such fallback the
viewer had, was removed with the Measure panel (#65); this is the decision that
replaced it (#64).

Among the shipped demos that is `earth-moon`, `ingenuity-jezero`,
`inner-planets-keplerian`, `iss` and `moonfall-shackleton`; the test
`event-search-availability.test.ts` pins the list, so a catalog gaining or
losing kernels is a visible change.

Kernels being loaded is not enough, because catalogs mix SPICE and non-SPICE
bodies. `io-volcanos` loads `base/naif` (de440s), so it has kernels and SPICE
resolves the name `Io`, but its Io is a `Builtin` analytic trajectory and de440s
carries no Galilean satellites. So the check is also per body and per window:
each chosen body must have coverage in a furnished SPK (`spkcov`) of the whole
search window, plus the few seconds GF evaluates beyond each end — partial
coverage fails inside GF as surely as none. Since `spkcov` reports merged
intervals, that means one interval contains the window, so a gap inside the
window is refused too. A body SPICE cannot identify, a body no SPK carries, and
a window the bodies do not wholly cover are each refused before the search
runs, each with its own message; recognising a name is never taken as evidence
of ephemeris.

That whole-window rule is exact where states are needed at the window's own
epochs: the observer always, and every body when the search is not
aberration-corrected. With light-time correction — and the viewer's analysis
context runs every search with `LT+S` — GF needs a target's states at
light-time-corrected epochs, earlier than the window for reception (`LT`, `CN`)
and later for transmission (`XLT`, `XCN`). So for those bodies the required span
is the window shifted by the one-way light time measured geometrically at each
edge, padded by a thousandth of the light time on top of the GF margin. An
Earth-observed occultation by Saturn in 2004 needs Saturn's ephemeris about 75
minutes before the window opens. Where a light time cannot be measured, only the
side the correction makes necessary regardless is checked, and anything subtler
is left to the provider's structured fault rather than promised.

The default search window follows the same requirements, so it is always one
the check accepts. `coverageWindow` trims the catalog span to each body's
coverage by the GF margin and, for a light-time-corrected target, moves the
edge on the corrected side in by the light time measured there: an LT search
starting where Saturn's SPK opens defaults to a window opening about 75 minutes
later, not 3 seconds. Both live in `apps/viewer/src/lib/event-availability.ts`,
a pure module the Event Finder wires to the scene that is up.
Continuous profiles on the timeline still sample every catalog — a profile
displays a quantity over time; it makes no claim about when an event happened.

## Where a search runs

CSPICE's GF routines are synchronous, and a fine step over a long window is
genuinely expensive — so a search on the main thread freezes the viewer for as
long as it runs: no camera, no scrubbing, not even a spinner. The viewer
therefore runs its searches in a worker (`GeometrySearchWorker`), furnished with
the kernels that search can reach — an SPK whose coverage misses the search
window cannot contribute to the answer, so the worker is given a narrowed set
rather than the catalog's whole one, and re-furnished when a search needs a
different set.

It is a *separate* worker from the trajectory cache's, for two reasons that both
come back to CSPICE being synchronous on a single-threaded worker. A search
sharing the cache worker blocks every trajectory build queued behind it for as
long as it runs. And cancelling a running search means terminating its worker,
which is only survivable if that worker holds nothing else — terminating the
cache worker would throw away the trajectory caches and the kernel pool they
depend on.

The worker is built on the first search, not at load: it is a second CSPICE heap
with its own copy of the catalog's SPKs, and a session that never searches should
not pay for it, and it is released again after a minute idle. One search runs at
a time; starting another supersedes it.

```ts
const search = geometryWorker.search({
  scope: geometryScopeForWindow(query.window),
  onProgress: ({ fraction, pass }) => showBar(fraction),
});
try {
  const result = await new EventSearch({ registry, provider: search.provider }).run(query);
} finally {
  // Says the whole search is over, which only the caller knows: from inside the
  // worker a search is however many calls its kind makes, and the last looks
  // like the rest. Idempotent, and it does not cancel anything still running.
  search.finish();
}

search.cancel();  // stops the call running now, and everything after it
```

The provider passes its arguments through untouched to the same heritage
adapter over the same kernels, so the worker path's results are the main-thread
path's results — the choice is about where the time is spent. Where there is no
worker (test mode, kernels dropped onto a kernel-free catalog) the viewer falls back to the
main-thread provider, which is the same code path it always was.

`cancel()` is what makes a long search survivable rather than merely
non-freezing: a superseded or cancelled search stops making calls instead of
running to completion and having its answer discarded. Calls rejected this way
throw `GeometrySearchCancelled`, which is how a caller tells "you stopped this"
from "this failed"; `EventSearch` reports it as a `provider-error` fault, so a
cancelling caller checks its own flag rather than showing that fault.

It also stops the CSPICE call executing right now, which is what frees the
*worker* rather than only the viewer — otherwise a quick search started straight
after a cancel queues behind the abandoned one. See
[progress and interruption](#progress-and-interruption) for how that reaches a
thread already inside CSPICE.

### Progress and interruption

CSPICE ships two tiers of geometry-finder routine. The simplified wrappers —
`gfdist_c`, `gfsep_c`, `gfposc_c`, `gfoclt_c` — take no progress handler and no
bail-out handler, which is why a search under them is one opaque synchronous call:
nothing to show, nothing to stop. The general routines underneath them,
`gfevnt_c` and `gfocce_c`, take both, and the viewer's searches now go through
those (`packages/cspice-wasm/native/gf-report.c` supplies the handlers in C, so
no JavaScript function pointers or wasm table growth are involved).

Progress and interruption are the same mechanism seen from two sides: CSPICE
calls the reporter and polls the bail-out handler from the same points inside the
search.

- **Progress** is the fraction of the *confinement window* swept, not of elapsed
  time. It advances unevenly — honest for a bar, misleading as an ETA. It is per
  call, and monotonic within one: a relational search sweeps its window once to
  find where the quantity is decreasing before it solves the relation, and CSPICE
  restarts its reporter at each of those passes, but the pass count is known
  before the call starts so each is mapped into its own slice. A search is still
  usually several calls, and the fraction restarts between them. So it says "this
  step is n% done"; nothing CSPICE reports can say how far the search as a whole
  has got, which is why no percentage is shown beside the bar.
  Progress is posted out of the worker from inside the running CSPICE call —
  a worker can `postMessage` from synchronous code, and since searches moved off
  the main thread there is a main thread free to receive it.
- **Interruption** works one way: cancelling a search the worker is executing
  terminates that worker. A worker blocked inside a synchronous CSPICE call will
  not read its own message queue until the call returns, so nothing sent to it
  can be seen; terminating is the only thing that always stops synchronous wasm.
  The next search rebuilds and re-furnishes transparently — about a second for
  the narrowed kernel set a search needs — against the tens of seconds a long
  search can run for. Cancelling a search that is *not* executing costs nothing
  and takes the worker down with it; see `GeometrySearchWorker`.

  This is why the geometry searches have a worker of their own. Terminating the
  trajectory-cache worker would throw away the caches and the kernel pool they
  depend on; terminating a worker that exists only to search throws away a
  search.

  `cspice-wasm` also offers a cooperative bail-out, polled by CSPICE from inside
  the running call, which stops a search in ~25 ms and keeps the worker's kernels
  furnished. Cosmolabe deliberately does not use it. It needs a
  `SharedArrayBuffer` to reach a thread already inside CSPICE, so it needs a
  cross-origin-isolated page — which GitHub Pages cannot arrange and an embedding
  host may not grant. Carrying it would mean two cancellation paths, a COOP/COEP
  requirement, and behaviour that differs by host, to save about a second on the
  one flow where a user aborts a running search and immediately starts another.
  It stays available to library callers who know their page is isolated.

That the general routines return the same windows as the simplified ones is
checked, not assumed: `packages/cspice-wasm/src/gf-reporting.test.ts` runs both
tiers over the same kernels and requires them to agree interval for interval, and
`packages/frames/src/reference-regression.test.ts` checks reporting results
against committed independent CSPICE outputs (see `docs/spice-retirement.md`).

Worker kernels are the one way the two paths can diverge. The viewer furnishes
SPK, LSK and text PCK into every worker, which is what a `gfdist` search reads
while its SPK chains stay in inertial frames. A chain can leave them: Rosetta's
bus origin (-226000) is placed relative to its centre of mass in the CK frame
ROS_SPACECRAFT, so even a center-to-center distance from it needs that frame's
definition, its spacecraft clock and its attitude (#361).

Each search's worker therefore gets the frame closure of what it reads
(`apps/viewer/src/lib/search-frame-closure.ts`), decided the same way for an eager
scene (facts measured from the furnished kernels, `search-kernels.ts`) and a
streamed one (facts from the manifest, `streamed-analysis.ts`, per padded chunk
and for the range/altitude lookups after it). The closure is a selection, never
a verdict: a superset of what SPICE could read, used only to decide what the
worker holds. Whether those kernels answer is decided by the search itself, in
the worker, with SPICE's own message when they do not.

- For each body read, the SPK segments SPICE could select over the window, and
  recursively each one's center, to the solar-system barycenter (SPICE may stop
  sooner, at a node target and observer share). A segment is passed over only
  where one SPICE certainly prefers covers it: a later kernel, or a later
  descriptor in the same file when the descriptor order is known (eager scenes).
  The manifest's grouped `spk` chains are a set, so within a file they mask
  nothing. Every non-inertial segment frame is followed over the span it may be
  used.
- For each such frame, by class: the text kernels that define it; for a CK
  frame, its clock (`CK_<id>_SCLK`, else id/1000) and that clock's text kernels,
  and every C-kernel carrying the structure over the span, whose base frames are
  then followed; for TK, dynamic and switch frames every frame they name (all of
  a switch frame's alternatives) and the bodies they name, whose chains are
  walked in turn; for PCK-class and built-in body-fixed frames, binary PCKs
  covering the span.
- The window is padded by a day plus, for an aberration-corrected search, the
  longest light time between its bodies (measured on the main thread; 20 000 s
  assumed where it cannot be), since a corrected state is read up to a light
  time from the search epoch. The same reach widens the position kernels chosen.
- Any fact the closure cannot establish -- an SPK with no recorded segment
  frames (an older manifest), a binary kernel of unknown type (a legacy
  `NAIF/DAF` file CSPICE has not identified), a text kernel that could not be
  read, a CK with unrecorded structures or base frames -- could hide a
  dependency on anything. The closure then selects every C-kernel, binary PCK,
  text kernel and unidentified kernel that can reach the padded window, and says
  why in its `incomplete` list.

Instrument kernels are not followed; no worker search reads an FOV. Frames a
kind declares in its `geometry` are followed the same way. A legacy `NAIF/DAF`
kernel is identified by CSPICE's own reading (`kdata_c`), in the eager loader
and in the manifest builder, never by its extension, and an eager search's base
set (position kernels, leapseconds, text PCKs) is chosen by each kernel's
measured type, so an SPK named `.spk` or a PCK named `.txt` is kept.

The plan and the search name participants through one resolver
(`search-participants.ts`): a streamed composite trajectory is planned under
the SPICE target its calls use, not its display name. A participant the
planner cannot resolve, or a query it cannot plan, selects everything rather
than a position-only set. Coverage is closed: a CK with a single discrete
record covers that instant, and a segment SPICE prefers masks an earlier one
exactly over its own closed coverage.

## The kinds that ship

Five SPICE kinds ship, plus a trajectory-analysis kind. Closest approach and
distance/range use `gfdist` with `observer`/`target`; eclipse/occultation uses
`gfoclt` with `observer`/`front`/`back`; angular separation uses `gfsep` and
phase angle `gfpa`; altitude / terrain clearance uses the shared
trajectory-analysis service (catalog states, SPICE and physical terrain), not GF:

| Kind | Yields | Params |
| --- | --- | --- |
| `closest-approach` | Instants — GF's own `LOCMIN`/`ABSMIN` distance extrema, refined by CSPICE rather than sampled in the UI — with altitude and range. | `scope` (every local minimum, or the deepest), `maxRangeKm` (optional filter). |
| `distance-range` | Intervals for `<`/`>`, instants for `=`. | `relation`, `distanceKm`. |
| `occultation` | Classified partial, full, and annular intervals from `GFOCLT`; using the Sun as `back` gives eclipse/shadow windows. | `state` (all classified states, or one state). |
| `angular-separation` | Intervals for `<`/`>`, instants for `=` and for the `LOCMIN`/`LOCMAX`/`ABSMIN`/`ABSMAX` extrema. Vertex at the observer, between `target` and `secondary`, point shapes, the search's correction on both directions. | `relation`, `angleDeg` (threshold relations only). |
| `phase-angle` | The same shapes of result. Vertex at the target: `illuminator` (default Sun) → `target` → `observer`. | `relation`, `angleDeg`. |
| `trajectory-extremum` | Instants for highest/lowest and every local peak/valley; intervals for above/below a height, with exact touches as instants. Sampled and locally refined, not certified. | `metric` (radial sphere, ellipsoid or physical terrain clearance), `extremum` (Highest, Lowest, All local peaks, All local valleys, Above…, Below…), `thresholdKm` (above/below), `candidateThresholdKm` (optional peak/valley filter), scope. |

A closest approach carries its altitude above the target's surface, when SPICE
knows the target's shape, ahead of the centre-to-centre range; the max-range
filter and the deepest-approach choice are both decided by range. A range window carries its
threshold, its duration, and the extreme range *inside* it — the endpoints sit
on the threshold by construction, so the interesting number is how close it got
(or how far it went), found with one nested extremum search. All three distance
metrics need the provider's `range`; without it the events still list.

Altitude events mirror those two semantics with height instead of range. *All
local peaks above 200 m* is every local maximum higher than 200 m, one instant
each; *Above 200 m* is every continuous span with height strictly greater than
200 m, carrying its duration and its own peak. A span's endpoints are the last
epochs at which the condition was verified (each boundary says whether it is a
bisected crossing, the search-window edge, a data gap or a numerical limit), so
a span never includes unverified time and is never bridged across missing state
or terrain: a gap splits it and marks both pieces partial. Reaching the
threshold exactly without crossing it is an instant, not a zero-length span.
A run of samples exactly at the threshold (a vehicle parked at that height) is
a plateau, neither a span nor a series of touches. A span the work budget
sampled more coarsely than requested, or whose refinement it stopped, is
partial too (`partialReasons: ['undersampled']`); other spans in the same
search keep their own verified status, and the response's `searches` list
says which searched intervals were complete, however many events each found.
A source that cannot say which times it covers (a SPICE target whose coverage
the working sets do not report) is never complete: its peaks, spans and best
candidate are kept, marked partial with temporal coverage `unknown` (spans add
`partialReasons: ['unknown-coverage']`), its search is partial, and no
full-scope winner is awarded. A gap that the catalog establishes, such as a
lifetime ending inside the window, stays `partial` either way.
A local peak or valley must also stand out from its surroundings by a minimum
prominence (`minProminenceKm`, default 1 m): how far it rises, or falls,
relative to the lowest (or highest) ground between it and the nearest strictly
more extreme point on each side. Equal heights (to within 1 µm) never bound one
another, so two equal peaks get the same prominence whichever comes first.
Prominence is measured only within a gap-free run of every evaluated epoch,
refinements included: an unavailable epoch found while refining splits the run,
so a gap never makes a candidate look larger or joins two stretches of data.
The 1 m default is a user-adjustable significance threshold that hides
sub-metre wiggles of a nearly flat profile (interpolation, grid seams,
roundoff). It is not a terrain resolution or a source error bound, and 0 lists
every raw turning point. The absolute filter
`thresholdKm` (peaks higher than X) is separate, and above/below spans are
unaffected. Each local result carries its `prominenceKm`.
Typed callers set `find` (`best`, `local`, `above`, `below`) and `thresholdKm`
on `TrajectoryExtremaQuery`; spans come back in the response's `intervals`.
In a streamed catalog the same solver reads vehicle states and body-fixed
orientations in the analysis worker from the manifest's working sets, chunk by
chunk, as surface-site analysis does, so results do not depend on what
playback has resident; a state the furnished kernels cannot give is a gap.
An angular window carries its threshold, its duration and the extreme angle
inside it; an angular instant carries the angle at that moment. Angles are
measured through the provider's optional `angle`: separation from two
`spkpos` directions with the search's correction (exactly GFSEP's quantity for
point shapes), phase from CSPICE `phaseq`. Without `angle` the events list with
no angle metric.

Separation and phase are different quantities and the kinds say so: separation
is measured *at the observer* (when is Titan within 2° of Saturn as seen from
Cassini?), phase *at the target* (how is the target lit as seen from the
observer?). Neither is illuminated fraction, which depends on the target's shape
and is not derived. Thresholds must lie strictly between 0° and 180°; GFSEP
handles conjunction and opposition directly, with no angle wrap to manage.

Phase angle is searched with CSPICE GFPA, which compares exactly the angle
`phaseq` evaluates: the target at the observer's light-time epoch under a
corrected `abcorr`, the illuminator corrected as seen from the target. GF's
windows, crossings and extrema are reported as found. A geometric (`NONE`)
phase is also exactly GFSEP's separation of illuminator and observer seen from
the target, so a provider without `gfpa` (an older CSPICE build) can still
answer it; a corrected phase search on such a provider refuses to run rather
than approximating. Transmission (`X…`) corrections are rejected, as `phaseq`
rejects them. Measured against direct CSPICE, reported boundaries sit within
1e-5° of the threshold for both kinds. CSPICE's GFPA has no progress or
interrupt handlers, so a phase search's progress moves once per GF call, and
cancelling still ends it by stopping the worker.

Coverage follows the calculation: phase reads the illuminator from the target
at the target's light-time epoch, declared as a vector `readAt` the
observer→target vector, and any light-time corrected state also needs the
target at the observer epoch itself, where SPICE starts its light-time
iteration. In streamed catalogs, GFPA and point-shape GFSEP run per working
set like distance searches; a global extremum is combined across working sets
by the measured angle of each set's candidate. Before a chunk is searched, its
own worker assesses the search's geometry over that working set's kernels (the
same assessment the eager path makes on the playback pool), and the search is
refused when any of the chunk's confinement falls outside it, even a gap
shorter than the step that GF would sample across.

As with every GF search, the step governs completeness: a window or extremum
shorter than the step can be missed.

FOV access and latitude/longitude crossings are further rows in that table, not
further subsystems.

## Adding a kind

```ts
const closestApproach: EventKind<{ /* … */ }> = {
  kind: 'closest-approach',
  label: 'Closest approach',
  temporality: 'instant',
  roles: [
    { role: 'observer', label: 'Observer' },
    { role: 'target', label: 'Target' },
  ],
  defaultStep: 3600,
  defaultAbcorr: 'NONE',
  primaryRole: 'target',
  validate: (query) => /* params only */ undefined,
  run: async (query, ctx) => {
    // query.step / query.abcorr / query.bodies already have defaults applied.
    const windows = await ctx.provider.gfdist(/* … */);
    return windows.map((w) => ({ id: ctx.nextEventId(), /* … */ }));
  },
};

registry.register(closestApproach);
```

`run` receives a `ResolvedEventQuery` — defaults already applied — and mints
ids through `ctx.nextEventId()`. Those ids are positional and unique within one
result set; the same query run twice mints the same ids, so treat them as an
address within a result rather than an identity for the event across searches.
Throw to fail; `EventSearch` wraps it as a `provider-error` fault.

Set `primaryRole` on the kind when one role is what its events are "about", so
selection does not fall back to a guess.

## Relationship to `EventFinder`

`geometry/EventFinder.ts` predates this model: a thin, synchronous wrapper that
returns bare `TimeWindow[]` with no body, label, or metric information, and one
method per event type. It still works and is still exported. New searches
should be `EventKind`s instead, so they inherit the list, timeline, selection,
and fault handling rather than each growing their own.
