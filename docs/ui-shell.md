# The 3D-first shell

The viewer's scene is the continuous base layer. Everything else — the rail,
the contextual panels, the timeline — floats over it. Nothing partitions the
viewport into dashboard regions, and nothing positions itself.

That last part is the rule this shell exists to enforce. Before it, panels each
carried their own `absolute top-3 left-3 …`, and the event finder, the measure
tool and the diagnostics panel all claimed the same slot: opening two drew one
on top of the other. A panel now says what it is; the shell decides where it
goes — and the user overrules the shell.

Two properties follow from "the arrangement is a default, not an address":

- **Panels are manipulable.** Drag a panel's header and it leaves the dock,
  floating where it was picked up, movable and resizable from there. The dock
  button sends it back.
- **Minimized is not closed.** An instrument you want out of the way keeps its
  search, its selection and its form; only its body is hidden. Closing is the
  separate, destructive act, and it should not be the only way to see the scene.
- **Attention has an order.** `shell.panelOrder` records which panel was touched
  most recently. One list answers two questions: which floating panel draws on
  top, and which surface Escape dismisses.

The shell lives in `apps/viewer/src/lib/shell.svelte.ts` (state) and
`apps/viewer/src/components/shell/` (the primitives).

## The pieces

| Piece | Responsibility |
| --- | --- |
| `TOOLS` | The tool table: id, label, icon, presentation, dock, width, shortcut. The rail, the keyboard map and anything else that enumerates tools read this one list. |
| `shell.openTools` | Open surfaces, least-recently-opened first. It is both the dock's stacking order and what Escape closes. |
| `shell.panels` | Per-panel placement: `{ minimized, float }`, keyed by `PanelKey`. Seeded for every panel, so none has to create its entry while rendering. |
| `shell.layout` | `desktop` or `compact`. One `matchMedia` listener, bound by `watchLayout()`. |
| `shell.activeSheet` | The one panel showing when compact. |
| `shell.panelOrder` | Focus order, least-recently-touched last-but-one. Drives floating `z-index` and Escape. |
| `shell.mounted` | Which panels are rendered. Panels register themselves, so the shell need not model why each one is up. |
| `panel-geometry.ts` | `clampFloat` / `moveFloat` / `resizeFloat` — the constraints on a floating rect, as plain functions so they can be tested without a browser. |
| `ToolRail` | The persistent rail. Icon width, never more. Opens surfaces; never contains them. |
| `InstrumentPanel` | The one panel primitive: quiet chrome, a caption, an optional `actions` snippet, and the minimize / float / dock / close controls. Owns the drag and resize gestures. |
| `PanelDock` | Lays open panels out down one side, or into one bottom sheet when compact. |
| `ToolPanels` | Maps the open `panel` tools to their components, in open order. |
| `TimelineDock` | Transport, time axis and playhead, the expandable region of tracks (plugin and observation tracks, mission activities, event lanes, geometry profiles) and the timeline navigator. |

## Timeline

The expanded timeline is one ordered list of tracks: plugin and observation
tracks, mission activities, event lanes and geometry profiles. One presentation
model (`lib/timeline-tracks.ts`) decides their order, grouping, visibility,
height and which track has focus; the components only draw what it returns.

- **Mission overview.** Expanded, an optional strip above the detail axis
  (`MissionOverview`, model in `mission-overview.ts`) shows the whole mission:
  phase bands from the catalog's phase activities, meaningful encounters
  (point-like activities and event results, labelled where there is room),
  activity / event and observation density, spans a window-limited track has
  not queried (hatched: unknown, not zero), the visible window as a brush and
  the playhead. It moves the viewport only: drag the brush to pan, its edges
  to zoom, drag across the strip to frame a span, click to centre, double-
  click a phase to fit it, arrows and +/− on the focused brush. Hover reads
  the model in memory, never seeking or fetching. It is on by default when
  the scene has a mission to show and toggled in the range menu; **Mission**
  in that menu is a range (the catalog's bounds), not the overview.
  Collapsed, the single bar keeps its local window and its small minimap.
- **Semantic zoom.** Lanes aggregate by pixels, not by fixed tiers
  (`timeline-aggregate.ts`): marks too narrow to tell apart where they touch
  become one counted cluster; a mark wide enough to read stays itself; the
  selected record never folds into a cluster. A cluster click zooms the
  window onto its members while that separates them and otherwise offers
  them as a choice — never a silent pick of one member. Activity lanes keep
  their own density bins and cluster menu.
- **Choosing a record.** A deliberate click on an identifiable mark (an
  activity, an event, an observation or plugin interval, in a lane or on
  the overview strip) focuses its track, selects the record and moves the
  clock to it: an exposure's acquisition epoch, an interval's or event's
  start. It never moves the camera or replays. A cluster zooms in while the
  window can still separate its members; once it cannot, it offers them as
  a choice. Hover only previews, a track label focuses its track without
  seeking, Fit and the range menu change the window only, and Fly to and
  Replay stay explicit. Lane bars and overview marks resolve to records
  through one mapping (`markRecord`), so both choose the same record.
- **Navigator.** Expanded, one bar under the tracks (`TimelineNavigator`)
  steps through the focused track's records: track, record, *n of N*,
  Previous and Next, a searchable chooser, **Fit**, and **Fly to** /
  **Replay** for observations. Previous, Next and the chooser select the
  record and move the clock to it, like a mark click. [ and ] inside the
  timeline, and Shift+[ / Shift+] anywhere, step the focused track the same
  way, collapsed too (the collapsed timeline is one transport bar, with no
  navigator row). The host's selection-only calls stay selection-only.
  Fly to and Replay show progress while they prepare; clicking again
  cancels, and a failure shows a short note beside the navigator.
- **Follow playhead.** Playback keeps the playhead in view until you pan,
  zoom or Fit the timeline by hand. The fixed-size Follow button beside the
  clock shows the state and never changes the bar's layout: pressed while
  following (press to stop), highlighted while detached (press to recenter).
  A deliberate seek (choosing a record, a step, a scrub, a typed time) turns
  Follow back on, as do recentering, a named range and **Mission**; play and
  pause do not. Clock changes from an embedding host follow the same rule as
  playback: they keep the playhead in view while Follow is on and leave a
  detached window where it is (`followClock` in `viewer-state`).
- **Zoom and pan.** Pinch, or Ctrl/⌘ + scroll, zooms smoothly about the
  pointer anywhere over the axis; a plain vertical scroll over the time bar
  zooms too. A sideways swipe or Shift + scroll pans. A plain vertical
  scroll over the tracks scrolls them. A gesture keeps its intent until the
  input goes quiet (`wheelGesture`), so inertia and diagonal drift never
  flip a pan into a zoom. A click on the axis — any track, a group header
  row right of its label, the gaps between rows — seeks; a drag pans; only a
  group's chevron and label collapse it.
- **Range.** One fixed-width control names the visible span: a named span
  (Hour, Day, Week, Month, Year) only while it is the one last chosen and
  the window is still that span, Mission when the whole navigable range
  shows, and otherwise the span itself, so a manual zoom never reads as a
  preset. Its title and menu give the actual extent. Its menu holds the
  named spans, the fits (selected record, results, activities, the tracked
  entity's available data), Go to Now when wall-clock Now is inside the
  range, and the mission overview toggle. A named span or Go to Now follows
  the playhead; a fit detaches Follow.
- **Clock, request, hover and Now.** Four times are drawn apart: the
  committed clock (solid playhead), a seek still loading in a streamed
  scene (dashed requested playhead; the clock holds at the last time that
  can be shown), the hover preview (ghost line), and wall-clock Now (a
  dotted green line labeled Now, only when it falls inside the range).
- **Tracks.** The **Tracks** menu (`TimelineTrackManager`) is the one add
  and manage flow. Its search adds a track: a catalog or plugin track that
  was removed, an event search or profile that is off the timeline, a new
  profile, or a new event search (which opens the Event Finder). Below it,
  tracks are grouped by body (default), by type or not at all; dragged,
  Alt+↑ / Alt+↓ or the row menu reorder them; S, M and L are height
  shortcuts beside the drag resize on each row's lower edge (double-click
  resets it); the track region's own height is dragged at its top edge. The
  footer undoes the last change and resets to the catalog's defaults.
  Group headings are left out when there is nothing to group.
- **Hide, remove, delete.** Every row has one quiet ⋯ menu (also on
  right-click or the context-menu key), with the same actions as the
  manager (`timeline-track-actions`). **Hide** keeps the row listed under
  Hidden. **Remove from timeline** takes it off the list too; it comes back
  through Add, or for an event search the Event Finder's Timeline checkbox.
  **Delete** an event search or profile removes the analysis itself, after a
  confirmation in the menu. None of them changes the 3D scene, and opening a
  tool never adds a track.
- **Layouts.** The layout (order, hidden and removed tracks, heights,
  grouping, collapsed groups, the overview and the track region's height) is
  kept per catalog in this browser (`localStorage`). A shared view link also
  carries the visible window, Follow, the focused track and the parts of the
  layout that differ from the defaults (`timeline-link-state`), validated and
  inside the link's 8,192 characters; never records or results. Opening it
  lays that over the personal layout for the session (catalog defaults →
  personal → shared view); the first change by hand makes it personal. Hosts
  read and set the layout with `getTimelineLayout` / `setTimelineLayout`.
- **Source and coverage.** An optional row per entity, added from the
  Tracks search ("Source and coverage: Cassini", or the tracked entity,
  which follows the camera), says where its state comes from across the
  window (`source-coverage`, `SourceTrackLane`). The tall band is
  provenance as each product declares it (reconstructed solid, predicted
  hatched, simulated dotted, unknown dashed outline, mixed where position
  and attitude differ, amber edges where one channel cannot be shown), with
  a short word where it fits. The thin band under it is readiness
  (resident, pending, not fetched, failed, stale, gap, unavailable), each
  with its own dash; position readiness includes the scene's kernel buffer.
  The chevron expands Position and Attitude channels, and the ? button opens
  the legend. Provenance is never inferred from the playhead, Now, a NAIF ID,
  a file name or a cache hit: a product that declares nothing reads as
  unknown. Drawing it samples coverage metadata only (about 120 reads a
  channel, edges refined by bisection) and never fetches. Source rows are
  part of the saved and shared layout.
- **Window-limited tracks.** A plugin or host track whose records can only
  be fetched over a bounded window declares `bounded` (`PluginTimelineTrack`):
  it is never asked for more than `maxSpan` at once or for the whole
  mission, the navigator counts what is loaded ("3 of 12 loaded · 340
  known"), Previous / Next past the loaded span ask its `neighbor`
  (cancelled by the next step, failures shown beside the navigator), and its
  selection is kept while the window moves away. Eager tracks are unchanged.

## Adding an analysis surface

Add a row to `TOOLS`, and a branch to `ToolPanels`. The component wraps its own
content in `InstrumentPanel` and positions nothing:

```svelte
<InstrumentPanel key="occultations" title="Occultations" width={toolDef('occultations').width} {onClose}>
  …
</InstrumentPanel>
```

The `key` is what makes a panel manipulable: without one it is a plain box,
because there is nowhere to keep its minimized flag or its float rect. `info`
and `pick` are keys without being tools — the body info panel follows the
selection and the pick readout follows a click, so neither belongs on the rail,
but both should move and minimize like anything else.

That is the whole integration. The rail button, the keyboard shortcut, the dock
placement, the stacking order, the Escape behaviour and the compact bottom-sheet
presentation all follow from the table row.

## Presentations

All current tools are `panel`s. This keeps the header, movement, minimization,
dock layout and compact-sheet behavior consistent, and prevents a legacy
full-screen backdrop from blocking another open tool. The presentation type
still leaves room for a genuinely transient drawer or menu in the future.

## Floating

Dragging a panel's header past a few pixels of slack converts it to floating at
the rect it already occupies, so the gesture reads as picking the panel up
rather than as it jumping somewhere and then moving. Floating panels use
`position: fixed`, which escapes the dock's scroll clipping with no portal.

Pressing anywhere on a floating panel raises it: `panelZIndex` is just its place
in `panelOrder`, offset from `FLOAT_Z_BASE` and bounded below the drawer and menu
layers, because a floating instrument is part of the workspace and should not
cover the catalog.

That is the entire mechanism. There is no tiling, no snapping and no
persistence — a rectangle, one ordered list, and two constraints:

- A panel cannot be resized below `MIN_PANEL_W` × `MIN_PANEL_H`.
- A grabbable strip always stays on screen (`KEEP_VISIBLE_X` / `_Y`), and the
  header never goes above the top edge. A panel dragged into a corner is always
  recoverable by dragging, which is why there is no "reset layout" command.

`reclampFloats` re-applies those when the window resizes, so a shrinking viewport
cannot strand a panel where nothing can reach it. It judges by the viewport it is
handed rather than by `shell.layout`: `resize` and the `matchMedia` listener fire
in no guaranteed order, so on the way down to a phone width it runs at least once
while the layout still says `desktop`.

Float rects outlive both closing a panel and a trip through the compact layout.
Where you put an instrument is a preference, and a window narrowed and widened
again should hand back the workspace you arranged, not a pile of panels in their
docks. Compact ignores the rects while it is active; it has nowhere to float
anything.

## Escape

Escape dismisses the topmost *visible* panel — `topVisiblePanel()`, the most
recently touched panel that is mounted and not minimized. Compact minimizes it;
desktop closes it. Then it falls through to pick mode, the selection, and a
camera reset, as it always did.

Two earlier versions got this wrong the same way, by going from list order rather
than from what was on screen: the first walked an if/else chain in source order,
so Escape closed whichever panel happened to be written first; the second took
the end of `openTools`, which ignores the selection-driven panels entirely and,
on a phone, could close a tool hidden behind the sheet being read.

## Measurements

Two CSS variables, published by `App.svelte` onto the shell root:

- `--size-rail` — the rail's width, or `0` when it is horizontal, so left-docked
  surfaces need no compact branch of their own.
- `--size-dock-base` — bottom of the viewport to the top of whatever docks above
  the bottom chrome.

`--size-dock-base` comes from `bind:clientHeight` on that chrome rather than from
a constant. Its height is not the shell's to choose: it grows with the expanded
lane region, with the shortcut strip, and at a phone width with a transport that
wraps. The first version used rem constants, and the wrapped transport promptly
grew underneath the rail and swallowed its clicks.

## Compact

The compact layout is a different presentation of the same state, never a second
feature model. No component has a mobile twin; `shell.layout` is the only thing
that branches.

Two rules shape it, both in service of keeping the scene primary:

- **One sheet at a time.** `shell.activeSheet` names it. Other open tools stay
  open with their state intact, and the rail switches between them — pressing
  the visible one puts it away, pressing any other brings it forward. The
  version this replaced scrolled every open panel into one tall sheet and left
  the scene a strip at the top.
- **One bar of chrome.** The rail and the transport share a single bottom dock,
  and the transport keeps to one row — play, axis, clock — with the rate and
  step controls behind the same expand toggle the lane region uses. Two stacked
  bars with a three-row wrapped transport cost the scene about a third of a
  phone screen before a sheet was even open.

The compact rail scrolls horizontally rather than squeezing. It fits today and
will not once #58's event kinds and #57's measurement tools arrive, and a row
that silently drops its last button is a worse failure than one that scrolls.
The buttons sit in an inner row with `margin: auto` rather than the scroller
using `justify-center`, which would clip the overflow at the *start* and put the
first tools permanently out of reach.

The rail marks a stowed tool differently from both a closed one and the one on
screen. That distinction is the point of minimizing: it is what tells the user
their search is still there.

## Visual grammar

The shell uses two type families with distinct jobs. Martian Mono is reserved
for scientific values: time, coordinates, distances, angles, identifiers and
telemetry. Public Sans belongs to panel titles, navigation, controls, labels,
body names and explanatory text. Both are bundled with the viewer; the
workspace does not depend on a web-font request.
Within panels, interface copy and controls share an explicit 11px baseline,
supporting metadata steps down to an explicit 10px minimum, and only analytical
values step up from that base. These are pixel tokens because the viewer uses a
13px root; rem-derived type here would otherwise fall below the minimum.

Desktop chrome is structurally attached to the viewport: a narrow rail at the
left and a timeline at the bottom, separated from the scene by one crisp line.
Panels remain movable surfaces above that frame. Their near-black material,
small radius and sparse shadow keep them related to the frame without reading
as generic dashboard cards. Only floating panels receive a shadow.

Canvas, panel, control, hover, selected, border, text, primary-accent and
event-accent colors are named semantic tokens in `app.css`. Blue is used for
active, selected, focused or primary state; restrained amber identifies event
information. Routine structure relies on surface contrast and spacing before
outlines.

Chrome feedback is shared: the same focus ring, quick transition timing and
pressed movement are used by panel, rail and timeline controls. Active and
stowed shell state is monochrome; blue is reserved for keyboard focus and
genuinely analytical or mission emphasis. Borders and surface area stay neutral
so the data retains the strongest visual emphasis. Nonessential chrome motion
collapses to effectively zero when the system requests reduced motion.

The expanded timeline uses a faint plotting grid instead of a card-like empty
state. Its transport remains secondary, while the white playhead is the highest
contrast element on the shared time axis.

At compact widths, controls retain touch-sized targets while the rail and
transport share one bottom surface. Secondary rate controls and the zoom menu
leave the transport row, and the clock uses time-only notation. An active sheet
is capped at 42 percent of the viewport and scrolls internally, preserving the
3D scene as the largest single region.

## What this is not

The arrangement is a useful default, not information architecture. Panel
positions, widths, chrome and the compact presentation are all meant to be
retuned from real scenes and workflows. Nothing here is a contract except that
panels do not position themselves.
