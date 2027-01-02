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
  (`MissionOverview`, model in `mission-overview.ts`): a stable frame of
  reference, across the dock's full width with a small inset. A record with
  `showInSummary: false` (data provenance, such as Europa Clipper's trajectory
  and pointing source records and its trajectory discontinuity) stays on its
  detailed track and out of the summary: no milestone tick, no density, no
  collapsed mark. Interval phases are still bands, and a curated overview
  priority still makes a milestone (`overviewDensityEts`). Its marks
  region is never shorter than 20 px, so a mission with only encounters
  (Ingenuity) is as readable and grabbable as one with density bands, and a
  catalog without phases gets no empty phase band. It has its
  own geometry and is never measured from the label gutter or readout rail
  below (only the ruler and the tracks share an x mapping), and a gesture
  keeps the plot's mapping from its press, so nothing that moves during a
  drag changes what the pointer means. A seek still loading draws the same
  dashed requested line on it, at its own scale. Its domain is the catalog's navigable range (it only grows as
  data extends it), never the visible window, so detail zoom and pan never
  move its scale and the brush is always the window's true proportion. The
  catalog declares no mission lifetime: the extent of the records on file
  (activities, else loaded observations or events) is marked for what it
  is, without texture. Bands appear only for data the scene has: contiguous
  phase bands as opaque fills whose labels take dark or light ink by the
  fill (`label-contrast.ts`), milestone pins, the starts of activities that
  are neither a phase nor a pin, and loaded observations as histograms (each
  record drawn once: a phase as a band, a milestone or event as a pin,
  anything else in the density), and hatching where window-limited
  providers have not queried (unknown, not zero) or failed (tinted); the
  range's end dates have their own inset row in the timeline's mono type.
  Milestones follow one policy (`overviewMilestone`, documented in
  `mission-activities.md`): a catalog's `overview.priority` and
  `shortLabel` first, then authored activities, then computed results; one
  pin per pixel keeps every record there as a member for hover; labels near
  either end run inward. Outside the brush the plot dims; text stays
  readable. Gestures, each with its own target: drag the brush (an outline
  at its true width with the standard small radius, and a pan target at
  least 16 px wide) to pan; its resize handles sit on the true edges,
  reaching outward, with grip blocks on the outline shown on hover or focus
  of the brush, and an edge keeps the pointer's offset so it never jumps;
  click elsewhere to center the window there without seeking, click a phase
  twice to fit it,
  wheel or pinch to zoom the same window the ruler zooms (`zoomScrubberBy`,
  anchored at the pointer clamped to the window), swipe to pan. Only the
  playhead's grip, a cap above the strip, seeks, through the transport's own
  scrub path (`scrubToEt`, `cancelScrub`). A canceled gesture puts back what
  it changed. Hover is band-aware and uses the timeline's one tooltip: a
  phase and its interval, a milestone with its exact time, a short list of
  the other records at that pixel and what a click does, a bin's interval and what it counts where it counts
  something (unknown where unqueried or failed), and otherwise just the time
  at the pointer, never a report that nothing happened.
- **Toolbar.** Expanded on desktop, the transport is its own line over the
  ruler: play, step, speed and **Tracks** on the left; the range control and
  the clock, each in a fixed slot, on the right. Neither sets the width of
  the label gutter (sized for row labels) or the readout rail (sized for
  short values), so most of the width goes to the plots, and a new
  duration, unit or time never moves the axis. The playhead crosses the
  ruler and lanes, never a control. Collapsed, the transport stays one line.
- **Speed.** One button shows the whole rate, plain forward (`1 day/s`)
  and with a minus in reverse (`−1 day/s`), in a slot wide enough for every
  supported rate; the play glyph points backward in reverse. Its menu has a
  Playback speed heading, a labeled Forward / Reverse selector, the clock's
  own rates to pick from directly (the current one checked) and the keys
  (↑ ↓ step the rate, R reverses); it fits its content within the viewport
  and scrolls at short heights. Choosing a speed or a direction, from the
  menu or a key, never starts or stops playback, and the keys step the rate
  within its direction.
- **Toolbar controls.** Every timeline control is a shared primitive (see
  `AGENTS.md`): the shared `Button` in its `icon` size for step and play and
  its `toolbar` size for speed, range and Tracks, `icon-row` for a row's menu
  and legend, `Input`, `InputGroup`, `Separator`, `SegmentedControl`, `Kbd`
  and the popover's header, title and description inside the menus. Only the
  marks, the ruler and the resize handles draw their own geometry. Playback
  (step, play, step, speed) is one group, its step and play buttons at the
  standard 32 px size in both states; Tracks (icon, label, chevron) follows
  the speed picker after a modest gap, icon-only only where the gutter
  measures too narrow for its label, and absent when collapsed. The range
  name sits in a fixed slot as wide as its longest value, with the chevron
  beside it, so a zoom, a rate change or a clock tick never moves the axis.
- **Expanded layout (1C).** On a desktop the expanded transport is one row:
  playback, speed and Tracks in the label gutter, the ruler over the plots,
  then the range and the UTC clock in the readout rail. The gutter follows
  the window between 240 and 320 px (21% of the dock); the rail is as wide
  as the range and the clock, and the rows share both columns. Below about a
  1200 px window the clock stacks the date over the whole time, both at the
  same size and brightness, with only "UTC" quieter. The collapsed bar and
  the phone layout are unchanged.
- **One playhead.** Expanded, the dock draws one playhead through the ruler
  and every row, with a forgiving grab target along its whole length:
  grabbing it anywhere scrubs, with data ready or a seek pending. The ruler
  draws no playhead of its own there. Collapsed, the mission strip under the
  ruler is passive context (where the window sits), never a drag target.
- **Tooltip while dragging.** A scrub shows the requested UTC time at the
  playhead in the one timeline tooltip, in its usual place, even while
  streamed data catches up (marked "Requested time"), and never a stale
  event card; a pan shows nothing; moving or resizing the overview window
  shows the window's start and end. Release or cancel clears it.
- **Toolbar dividers.** Two inset dividers with the structural token: between
  playback and Tracks, and between the range and the clock. Speed, range and
  Tracks labels share one foreground; the clock is the prominent readout.
  The range button is a fixed width (its longest name plus the chevron, the
  name and chevron together at its start) and its popover anchors to its
  start, so zooming from inside the open popover moves nothing.
  Collapsed, the speed keeps a slot as wide as its longest rate, so a rate
  change never moves the ruler.
- **One gesture contract.** The ruler and every track plot share one
  interaction plane (`timelineSurface`): a click seeks (snapped to a nearby
  event), a background drag pans the window, a drag from the playhead (a
  thin line with a wider grab target) scrubs the clock, and a press on a
  mark waits for intent so a drag from it pans and never selects. Collapsed
  or expanded, the ruler is the same. A canceled or interrupted scrub
  withdraws the seek it was holding for (a streamed seek not yet shown); a
  seek already shown stays, the window never moves on cancel, and Follow
  is left as the scrub set it. The readiness strip is part of the same axis:
  hover, seek and scrub work there as on the ruler, and the time tooltip
  adds what the strip says at that time (or that it doesn't know). A press
  resolves to the same target as the hover there: on the collapsed ruler,
  one record under the pointer is chosen (selected, the clock at its
  start), a cluster or empty time seeks to the pointer's time, and a drag
  still pans or scrubs. Expanded with rows, the ruler draws no marks and
  holds no hidden targets: a press seeks to exactly the time under the
  pointer; a record at the playhead is chosen by a click and
  scrubbed by a drag. Collapsed, the ruler leads with its
  dates and a quiet row of marks: no minimap (the expanded overview and the
  range menu give the mission context) and no mission-phase fills. Every
  mark sits in one band (about 9 px tall) with one baseline and height at
  every zoom: an instant is a thin, high-contrast tick, an interval its true
  width and at least 2 px, hover brightens only the mark it names, and overlapping
  records a quiet density mark drawn where its members actually fall
  (`unionSpans`), never a badge-sized box. Color gives the family, and
  hover, current and selection change brightness or outline, never a mark's
  height or place, so marks only move with time as the window pans or
  zooms. A wheel zoom or pan clears the hover and reads it again at the
  pointer. No count badges: numbered clusters belong to the expanded lanes.
- **Snapping.** A hover snaps to the marks its own row draws, with their
  identity and geometry (each row publishes them): a point to its exact
  epoch, an interval to its start or end and, inside it, the time at the
  cursor; a cluster previews as its count, range and members, never as one
  event at a synthetic date. Plot targets carry no
  browser tooltip; the one callout names them.
- **One tooltip.** Every transient hover (an event, observation or cluster
  on a lane or the ruler, the overview, the readiness strip) shows in one
  tooltip: a surface with its own hover owns it while the pointer is on it,
  elsewhere an event preview does, and otherwise the time at the pointer
  (to the precision a pixel carries there). Never two at once, nothing
  while a drag pans or scrubs, always a small gap above the dock, expanded
  or collapsed, following the time across and clamped to the window's
  edges. Its content has one model everywhere (`timeline-tooltip.ts`): a
  title with a glyph in the record's own color (an activity in its lane's
  color), then when (one epoch, or start – end with UTC once and both dates
  only when they differ), then a few facts such as a metric or Duration, and
  for a cluster its first few members, each in its color, then "and N
  more". No line about what a click does. The overview draws its own faint
  hover line. The selected-event inspector is persistent and separate.
- **Transport.** The local window's scrubber and its time ruler: UTC ticks
  aligned to whole hours, days, months or years (`time-ruler.ts`), labeled
  throughout (quieter where marks share the track). The scene's readiness
  (loaded, loading, failed, not loaded; amber where no attitude kernel has
  data) has its own thin strip under the ruler with a hover readout in the
  shared callout, and is never attributed to one body. Play and step stay
  direct; speed and reverse are one menu with a chevron, the same collapsed
  and expanded. The range popover (about 320 px) is built from the shared
  UI parts: a Time range header with the exact extent in quieter tabular
  type, labeled Zoom out and Zoom in buttons with one quiet hint under
  them for the keys, scrolling and pinching, the
  named ranges as one grouped selection in a three-column grid, a Custom
  range (UTC) section (the fields don't repeat UTC; Start and End labels over
  full-width fields, then Apply range; a draft taken when the popover opens, which the window
  moving never resets; it applies exactly or says what's wrong, never
  swapped or clamped, and leaves Follow off so playback can't move the
  typed dates), descriptive fit actions (Fit selected activity or event,
  Fit search results, Fit all activities, Fit available data for the
  tracked body, Go to Now) and the view settings with one check
  style. The − and + (or =) keys zoom the timeline through the app's one
  keyboard map (`keymap.ts`, dispatched in `App.svelte`, listed in the
  keyboard help), never in a text field, slider, menu or list, or with
  Ctrl, ⌘ or Alt; a press on the timeline leaves no focus on the speed or
  range buttons. Every zoom (wheel, pinch, keys, the
  menu, the overview) goes through `zoomTimeline`: a step of two, about the
  pointer's time when it's on the timeline, else the playhead in view, else
  the window's center, and a zoom that changes the window turns Follow off.
  None of them moves the time. The local playhead runs as one line from the ruler through every
  row. Marks that the screen can't separate become clusters laid out with
  the renderer's own budget (`timeline-aggregate.ts`): a count capsule sized
  for its digits only where it fits between its neighbours, else a
  low-profile density mark at the members' true extent; boxes never
  overlap, tooltips give the count, extent and what a click does (zoom in or
  choose one), and a cluster never previews or selects a representative
  member.
- **Semantic zoom.** Lanes aggregate by pixels, not by fixed tiers
  (`timeline-aggregate.ts`): marks too narrow to tell apart where they touch
  become one counted cluster; a mark wide enough to read stays itself; the
  selected record never folds into a cluster. One rule for every cluster
  (`clusterClick`), in activity, observation, plugin and event lanes and on
  the ruler: a click zooms one step onto its members while that can
  separate them, and offers them as a choice when they share an epoch or
  further zoom can't, never a silent pick of one member; Shift- or
  Alt-click offers the choice at once. Picking a member seeks; zooming
  never moves the clock. Activity lanes keep their own density bins. Every counted cluster, in every
  lane, the activity lanes and the ruler, uses one primitive (`.tl-cluster`
  in `app.css`): the same capsule, count type, contrast and states, at the
  aggregation's computed box with no lane's own transform, fade or radius;
  a density mark where no readable count fits is a quiet solid strip, never
  ticks.
- **Activity bars.** A bar is its exact clipped interval, and rows are
  assigned from those true extents, so a sliver of a phase at the window's
  edge never pushes the next phase onto another row; an interval only
  touching the window is not drawn. A bar narrower than a target keeps its
  true width with a wider invisible hit area. A lane is at least as tall as
  its rows, never an inner scrollbar. A name goes inside a bar only when it
  fits whole, else beside it (after or before, where the row has room),
  else nowhere: hover, focus and selection name it. Overview phase labels
  follow the same rule.
- **Profiles.** A profile draws and hovers only events between its own
  bodies (a mission activity's body counts, so Cassini's Jupiter flyby is on
  the Cassini to Jupiter distance plot), an interval only as its two dashed
  edges, never a fill; hovering the trace reads a value at any time, not the
  card of a phase it sits in. Phase emphasis stays in the phase lane.
- **Rows.** A row's left cell holds real, full-height buttons side by side
  and nothing overlaid: a disclosure chevron where the row has children,
  the name's button filling the rest (it selects the track; a second click
  clears it), then the row's menus and legend. A chevron press shows or
  hides the children without selecting or moving the clock; selecting never
  collapses. Space and Enter on a focused control press it and never also
  play or pause. One disclosure
  chevron serves groups and coverage tracks. Every track label reserves the
  chevron column, so names align; grouped tracks sit one step inside their
  group heading and a coverage track's Position and Attitude one more,
  quieter. Grouped by body, a coverage row does not repeat the body's name.
- **Callouts and timestamps.** Event, phase, coverage and date callouts sit
  above the whole dock when there is room, clamped to the viewport; a
  profile's value stays beside its line. One callout at a time. A bare time
  (the ruler's ghost label, the overview's date tip, a drag's requested
  time) uses one timestamp text and monospace style (`timelineTimestamp`).
- **Instants and intervals.** An instantaneous activity is a diamond in
  every state: hover, focus, current time and selection change the diamond
  itself (brighter, outlined, larger), never add a rectangle around its
  invisible hit target. An interval is a band, and selection emphasizes the
  band.
- **Overview events.** An event's tick and label on the mission overview
  have hover and focus, and a click or Enter seeks to the record's exact
  time, inside the visible window or outside it. A tick that is one record
  also selects that record, as a mark on its own track does; a tick that
  several records share only moves the view and the clock, and never picks
  one of them; dragging its playhead
  shows the requested time while the clock waits for data. Hover, cursor,
  click and drag share one pick from what is under the pointer, in order:
  the playhead grip, a window edge, an event pin or label (a label names its
  own record), the window, empty space. A drag from an event inside the
  window pans it; outside, it draws a range.
- **Choosing a record.** A deliberate click on an identifiable mark (an
  activity, an event, an observation or plugin interval, in a lane or on
  the overview strip) focuses its track, selects the record and moves the
  clock to it: an exposure's acquisition epoch, an interval's or event's
  start. It never moves the camera or replays. A cluster zooms in while the
  window can still separate its members; once it cannot, it offers them as
  a choice. Hover only previews, a track label focuses its track without
  seeking (pressing it again, or Escape inside the timeline, clears the
  focus; only the row focus changes), Fit and the range menu change the window only, and Fly to and
  Replay stay explicit. Lane bars and overview marks resolve to records
  through one mapping (`markRecord`), so both choose the same record.
- **Navigator.** Expanded with tracks to navigate, one footer under the
  tracks is always there, so the dock's height never jumps as focus changes.
  Both states render into one footer component (`TimelineNavigatorFooter`),
  which owns its layout: one line on a desktop, the same height either way.
  With a track focused (`TimelineNavigator`) it steps through that track's
  records; with none (`TimelineNavigatorEmpty`) it offers Choose track and
  says no activity is selected, its arrows off, and nothing is selected for
  the user. A scene with nothing to navigate, and the collapsed bar, have no
  footer. The focused bar has track, record, *n of N*,
  Previous and Next, a searchable chooser, **Fit**, and **Fly to** /
  **Replay** for observations. Previous, Next and the chooser select the
  record and move the clock to it, like a mark click. [ and ] inside the
  timeline, and Shift+[ / Shift+] anywhere, step the focused track the same
  way, or with none focused (or the focused track hidden or removed) the
  nearest record on any shown track, which focuses its track; collapsed too (the collapsed timeline is one transport bar, with no
  navigator row). The host's selection-only calls stay selection-only.
  A step past a window-limited track's loaded span is one shared,
  cancellable operation for the keys, the dock and the bar
  (`timeline-navigation`): a newer step, a choice, another focused track, a
  seek or another catalog cancels it, so a late answer never moves the
  clock; its outcome shows in the bar, or over the collapsed dock.
  The focused track has one treatment on every row: a quiet full-row tint
  and a brighter name (`--row-selected-bg`, `.row-selected` elsewhere).
  Fly to and Replay show progress while they prepare; clicking again
  cancels, and a failure shows a short note beside the navigator.
- **Follow playhead.** A setting in the range menu (checked on or off),
  with **Recenter on playhead** beside it and on the `.` key. While playing
  with Follow on, the playhead moves freely up to the leading edge (80% of
  the window going forward, 20% in reverse) and the window then slides by
  just enough to keep it there, at the same scale (`windowDuringPlayback`);
  a far jump recentres like a seek. A manual pan, zoom or Fit detaches
  without stopping playback; a deliberate seek, a named range, **Mission**
  and Go to Now follow again; play and pause leave it alone. Clock changes
  from an embedding host follow the same rule as playback (`followClock`).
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
  scene (one dashed requested line through the ruler and every track, and
  on the overview at its own scale, from the clock's own held seek, gone
  when the seek is shown, canceled or superseded; the clock holds at the
  last time that can be shown), the hover preview (ghost line), and
  wall-clock Now (a
  restrained dashed red line labeled Now, only when it falls inside the
  range).
- **Tracks.** The **Tracks** popover (`TimelineTrackManager`) has a Manage
  view and an Add view. Manage lists the tracks in their groups (by body,
  by type or none), each with a grip, its name, a show/hide eye and its ⋯
  menu (move, height, hide, remove, delete); hidden tracks stay listed,
  dimmed. Drag a grip to reorder within the track's group, with an
  insertion line, edge auto-scroll and Escape to cancel; Alt+↑ / Alt+↓ and
  the menu do the same; with Group: None every track orders freely, and a
  body group's menu moves the whole group (`placeTrackInGroup`,
  `moveGroup`). The footer undoes and resets to the catalog's defaults. Add
  track starts from what can be added: a geometry profile (a focused form),
  an event search (opens the Event Finder), a data coverage track (an
  entity picker led by Follow tracked entity, then the tracked, selected and
  spacecraft bodies; search for the rest), and tracks or analyses taken off
  the timeline. Its search covers all of them. Names truncate and
  descriptions wrap; nothing in the popover scrolls sideways, and a drag
  that ends outside it does not close it. With no tracks shown, the lane
  region offers Add track instead of a status line. Rows still resize by
  dragging their lower edge; the track region by its top edge.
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
- **Data coverage.** An optional row per entity, added from Add track →
  Data coverage (or Follow tracked entity), says whether position and
  attitude data is held for it (`source-coverage`, `SourceTrackLane`), from
  each model's cached coverage inventory (re-read only when kernels, the
  streamed buffer or host data change; nothing is evaluated, sampled or
  fetched). Exact readouts (`exactAt`) read the cached spans at the
  inspected time, independent of the window and zoom; drawing merges what
  is narrower than a pixel and never feeds a readout. States claim no more
  than the metadata: data held (one level of center checked; deeper chains
  are not); declared only (trajectory bounds, or a catalog's pointing
  windows no loaded C-kernel holds); not loaded, meaning known to the
  archive and nobody has asked for it; loading, only where a request is
  actually out (`ArchiveIndex.requestedCoverage`, residency `pending`);
  load failed; no data; analytic (a model that evaluates in closed form at
  any time, such as a uniform rotation, a fixed point or an inertial frame);
  and unknown where metadata can't establish it, including time outside a
  streamed scene's loaded files. Hovering never starts a load, and the exact
  answer says Not loaded, not Loading, until a request is out (the
  `not-loaded` reason, apart from `pending`). A composite model (Cassini's arcs from the Sun to Saturn)
  composes its arcs' inventories, each with its own active center, so the
  rows follow the arcs rather than one static parent. Statuses are plain
  and the same on bands, legend and readouts: Loaded, Not loaded, Loading,
  No data, Expected coverage (a declared range not verified as loaded),
  Coverage unknown, Load failed, plus Analytic where it applies, drawn as
  quiet solid fills (no periodic patterns that read as ruler ticks). Loaded
  data whose center at that time has none is its own state, Center missing,
  naming the center and its own state (not loaded, loading, failed, no
  data). A streamed source's spans follow its index's own readiness,
  split at every indexed kernel's start and end (`ArchiveIndex.boundaries`),
  so a file inside one union window still shows. A composite trajectory
  answers with its active arc's reason, and a dependency names the body in
  the placement chain that fails. A rotation shown in its fallback frame
  says so in the band and the readout. A C-kernel that lands on its own
  refreshes the rows. The row reads "Data coverage" then its body, with a
  Tracked tag before the name of a tracked-entity row; readouts are quieter
  than names, exceptional states emphasized. Its details say which time they
  answer for (the pointer's or the playhead's). Rows asking about the same
  body at the same time share one exact read (`ExactCache`).
  The readout at the inspected time comes from the universe's own
  availability answer (`stateAvailability`), not from geometry sampling;
  click it for the per-channel detail and declared provenance ("source not
  specified" when none). Expanded, each channel draws one plot and the
  entity row is a header only. Nothing claims what the renderer does with
  the data. No attitude model differs from missing attitude data. Data
  coverage rows are part of the saved and shared layout.
- **Profiles.** A streamed profile still computing its exact samples says
  so in the readout rail ("Computing 37%", never 100% before every sample
  is in) and draws a quiet hatch over exactly the stretches still pending,
  from each sample's own readiness; computed traces stay drawn, a settled
  gap (no geometry there) stays blank, and a failed load offers Retry. The
  min and max are marked provisional (≈) while sampling.
- **Events on a profile.** Each profile row's configuration chooses Related
  (default), All or None. Related keeps the events whose participant
  metadata names both of the profile's bodies, in any role, plus any
  selected or previewed event: a heuristic on the metadata the events carry,
  which infers no missing participants and claims nothing about other
  events; events with incomplete participant data may be left out. The
  filter runs on every event record in view before any aggregation, so a
  related event never vanishes for having clustered with an unrelated one on
  the ruler; then the row aggregates by its own pixel width, drawing events
  it can't tell apart as one quiet density mark (a selected or previewed
  event always stays its own mark), and its hover targets are its single
  marks. The mode is part of the track layout (`annotations`, by track id;
  Related is the default and not stored), so it is saved per catalog,
  cleared by Reset, carried by shared views and read and written by the host
  (`getTimelineLayout`, `setTimelineLayout`).
- **Groups.** Grouped by type, Encounters, Mission phases and other
  activity tracks share a "Mission activities" group that collapses
  together. Group headers show only where they group something: more than
  one group, at least one with more than one track. A group header has the
  structural rule above it and another between it and its first track;
  peer tracks, and a track's nested Position and Attitude channels, a subtle
  one; and whatever comes last closes with a subtle rule. Each boundary is
  drawn once. The rules belong to the layout (`.track-slot`, `.track-group`),
  not to any one kind of row, so activity lanes, event lanes, plugin tracks,
  profiles and coverage share them.
- **Window-limited tracks.** A plugin or host track whose records can only
  be fetched over a bounded window declares `bounded` (`PluginTimelineTrack`):
  it is never asked for more than `maxSpan` at once or for the whole
  mission, the navigator counts what is loaded ("3 of 12 loaded · 340
  known"), Previous / Next past the loaded span ask its `neighbor`
  (canceled by the next step, failures shown beside the navigator), and its
  selection is kept while the window moves away. A provider that fails for
  a window stays listed and says so on its row, and the overview tints that
  span as failed: unknown, which is neither "not asked" nor "none found".
  Eager tracks are unchanged.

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
