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
| `TOOLS` | The panel table: id, label, icon, presentation, dock, width. |
| `ENTRIES` (`tool-registry.svelte.ts`) | Where every tool is found: its category, description, shortcut, availability and state, for panels and for the entries that are not panels (the probe, a timeline profile, a view link). The rail, its flyouts, pins, the Tools sheet, search and the tool shortcuts all read this one list. |
| `shell.openTools` | Open surfaces, least-recently-opened first. It is both the dock's stacking order and what Escape closes. |
| `shell.panels` | Per-panel placement: `{ minimized, float }`, keyed by `PanelKey`. Seeded for every panel, so none has to create its entry while rendering. |
| `shell.layout` | `desktop` or `compact`. One `matchMedia` listener, bound by `watchLayout()`. |
| `shell.activeSheet` | The one panel showing when compact. |
| `shell.panelOrder` | Focus order, least-recently-touched last-but-one. Drives floating `z-index` and Escape. |
| `shell.mounted` | Which panels are rendered. Panels register themselves, so the shell need not model why each one is up. |
| `panel-geometry.ts` | `clampFloat` / `moveFloat` / `resizeFloat` — the constraints on a floating rect, as plain functions so they can be tested without a browser. |
| `ToolRail` | The persistent rail: a fixed set of buttons, then the user's pins. Opens surfaces; never contains them. |
| `ToolFlyout` | One category's tools, or the open ones, by name, with state, shortcut, close and pin controls. |
| `ToolDirectory` | The rail opened out: every tool by name, in the same order. |
| `Tip` | What a button without words is, in the shared tooltip: name, shortcut, and state or reason. |
| `PhoneBar`, `ToolsSheet` | The same registry at phone width: five labeled buttons, and every tool in one sheet. |
| `InstrumentPanel` | The one panel primitive: quiet chrome, a caption, an optional `actions` snippet, and the minimize / float / dock / close controls. Owns the drag and resize gestures. |
| `PanelDock` | Lays open panels out down one side, or into one bottom sheet when compact. |
| `WorkspacePanels` | Renders every open panel once and places its element in the dock the layout calls for, so changing dock, sheet or window size never makes a panel again. |
| `ToolPanel` | Maps a tool to its component. |
| `TimelineDock` | Transport, time axis and playhead, plus the expandable region that event lanes and geometry profiles share. |

## Adding an analysis surface

Add a row to `TOOLS`, a branch to `ToolPanel`, and a `panel(…)` line to
`ENTRIES` that gives it a category and a few words on what it does. A test fails
if a tool has no entry. The component wraps its own content in `InstrumentPanel` and positions nothing:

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

That is the whole integration. The flyout row, the pin, the search result, the
dock placement, the stacking order, the Escape behaviour and the compact
bottom-sheet presentation all follow from those rows. A shortcut is a line in
`keymap.ts`, named by the entry's `binding`. No new tool adds a permanent icon.

## Finding a tool

The rail starts with what acts at once: the button that expands it, Open catalog,
Search, Display and Open tools. Then come the categories (Explore, Analyze, Observe,
Surface, Views, More), and last, on their own ground, the tools the user pinned.
Bodies, Events and Geometry are pinned to begin with. Nothing else is ever added to
it: opening a tool changes marks, not buttons.

| Category | Tools |
| --- | --- |
| Explore | Bodies, Navigate, Camera, Body info |
| Analyze | Events, Geometry, Probe point, Timeline profile |
| Observe | Observations, Instrument view |
| Surface | Surface layers, Surface planner |
| Views | Copy view link, Saved views |
| More | Ask Cosmolabe, Script, Diagnostics, Keyboard shortcuts, and the rail's own options |

**Pressing.** There are two verbs, and which one a control uses never varies:

- *A tool's own control* toggles: a pin, its row in the expanded rail or in a
  category's flyout, its shortcut. It opens a closed tool, restores a minimized one
  (nobody can see that there is something to close) and closes one that is showing,
  or turns a mode off. On a phone it puts the sheet away instead. An action, which
  has nothing to be open, just runs. The control says it is pressed in while the tool
  is showing.
- *A way to a tool* (the list of open tools, a search result, a tool in the phone's
  Tools sheet, a link in the body inspector) opens, restores or raises. It never
  closes, so a tool already open but buried comes to the front with its work intact.

`I` is the exception: it opens or raises Instrument view and never closes it, as it
did before there was a rail to toggle from.

Opening a tool from a flyout closes the flyout. Closing one leaves it, with the
keyboard on the same row. Escape closes the flyout,
or a phone's Tools sheet, and nothing else: a drawing, an edit, a pick and the probe
carry on. Focus returns to the launcher.

**Hovering** is a preview, for a mouse (`flyout-intent.ts`). A flyout opens after a
220 ms rest on its launcher, changes at once along the rail, and closes 90 ms after
the pointer leaves for the scene, or 260 ms if it is on its way to the flyout. The
gap between two launchers counts as neither, however slowly it is crossed. A
launcher crossed on the way there does not take it. A hover moves no focus and opens
no tool. Pressing the launcher, or using the flyout, holds it: the mouse then neither
closes it nor changes what it shows. Pressing anything else, a pin included, closes
it. There is one flyout, so changing category does not animate it again. Touch and
the keyboard open it by pressing.

**Open tools** counts the tools that are open and lists them, whichever category
each is from: choosing one restores or raises it, and × closes it. Every row there is
open, so none is filled in: a dot or a ring says which are showing, and words are kept
for one that is minimized or a mode, such as the probe, that is on. That is where a
panel that was put away is always found. When a row goes, focus moves to its
neighbor, and to the list when it was the last.

**Expanded**, the rail is the same rail with its words showing (`ToolDirectory`). It is
optional and remembered. Every button keeps its order, its height and its icon's
place; a category unfolds where it is instead of opening a flyout. Only Explore is
open to begin with. Each group opens and folds on its own, and every choice is
remembered, having all of them open included; a folded group still shows whether one
of its tools is open. What a flyout says under a name is its tooltip there. The pins
come last, under their own heading with *Reset*, and outside the part that scrolls, so
they are in reach whatever is unfolded and adding one moves nothing above it. A pinned
tool is in its group as well, and both rows are the same tool. A flyout follows its
button when the list scrolls, and closes when the button goes out of view. Docked
panels move over through `--size-rail`. A floating panel the rail would cover is moved
clear, and goes back when the rail closes unless the user has moved it since.

**Rows** are one size everywhere: `--tool-row`, which is a rail button and its gap, so
a short window makes both smaller together. A flyout row with a line under its name is
8 px taller. Rows meet edge to edge, and what is filled in is drawn inside them, so
there is no spot between two that does nothing. A row's pin has its own place at the
end, seen or not: pointing at a row never changes what a press there does. Names are in
the primary text color, and headings, shortcuts and notes in the secondary one.

**Marks.** A tool that is showing is filled in, on its pin and on its row. A ring is
one that was minimized. A category has one small mark for all of its tools, a dot if
any is showing and otherwise a ring. A launcher is highlighted only while its flyout
is open. A flyout row says its state in words too. An active fault puts a badge on
More, so it is seen whether or not Diagnostics is pinned, and leads the phone's Tools
sheet.

**Tooltips** are the shared component, through `Tip`, on every button without words.
A category has none, because its flyout is one. A tooltip for anything in a row stands
beside the row (`anchor`), outside the rail, and not over the next row. Use `Tip` rather
than `title`.

**Pins** are stored with the viewer's other preferences, by registry id, and are
always drawn in registry order. They come after the launchers, so pinning never
moves one. A short window gets smaller buttons first; then pins that do not fit are
left off rather than clipped, and are still in their flyouts. An id this build does
not know, or a tool the open catalog has nothing for, is kept in storage and not
drawn. *More* has *Reset pinned tools*, and the expanded rail has it beside its pins.

**Availability** has three ways of not being ready. A tool the deployment or host
does not have (Ask without a model, panels with `analysisPanels: false`) is not
mentioned. One the open catalog has nothing for (Observations without records or
archives, Instrument view without an instrument) is listed with the reason. That is
judged by what the catalog declares, never by what has loaded, so a streamed scene
does not lose a tool between segments. One that must wait (Copy view link while a
search runs) stays where it is, with the reason. A command or shortcut that opens a
surface follows the same rule: *Open catalog*, *Go to coordinates…* and *Next
instrument sensor* are not offered where the host turned their surface off.

**From a body**, the inspector's *Tools for …* row goes to that body: its sensors at
any depth, its layers whatever its shape, and its observations, in the scene or, when
only an archive has them, in Discover. The Camera panel also opens from the
tracking and frame readout at the top of the scene and from the right-click menu.

**The readout at the top** belongs to the viewport and stays in the middle while it
fits. Docked panels start at the same height, so `placeContext` (`context-bar.ts`) moves
it over by as much as it must. Where less than it needs is left between two docks, it
keeps the whole width and the docks start below it (`shell.contextStrip`). A panel the
user floated is left where it is.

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
in `panelOrder`, offset from `FLOAT_Z_BASE`. That orders panels among themselves
only. Every dock sits in one layer (`WorkspacePanels`), so a panel lifted out of
the left dock can come in front of one from the right, and none of them covers
the rail or a menu.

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

## Out of sight

A panel behind another sheet, under the Tools sheet, in zen mode or minimized stays
mounted, so it keeps its search, its draft and its running script. It should not also
keep working out readouts nobody can see. A panel that follows the clock or the frame
reads them through `panelView(key)` instead of `vs`: while the panel is out of sight
they no longer wake it, and it catches up when it is next on screen. A menu or popover
it had open closes, because those are drawn outside the panel. The shared popover,
menu and select each do that for the panel they are in (`panel-overlays.svelte.ts`),
so hiding one panel touches no other's, nor a host page's.

## Measurements

Two CSS variables, published by `App.svelte` onto the shell root:

- `--size-rail` — the rail's width, or `0` when the bar is at the bottom, so
  left-docked surfaces need no compact branch of their own. It comes from
  `railWidth`: expanding it and a coarse pointer both widen the rail.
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
  open with their state intact, and the Tools sheet lists them first. The
  version this replaced scrolled every open panel into one tall sheet and left
  the scene a strip at the top.
- **One bar of chrome.** The phone's tool bar and the transport share a single bottom dock,
  and the transport keeps to one row — play, axis, clock — with the rate and
  step controls behind the same expand toggle the lane region uses. Two stacked
  bars with a three-row wrapped transport cost the scene about a third of a
  phone screen before a sheet was even open.

**Out of sight is not closed.** A minimized panel, one behind another sheet or
under the Tools sheet, and every panel in zen mode or across a change of layout is
hidden, never unmounted. Its search, its draft and a running script last until the
tool is closed or another catalog loads. Work that needs the panel in front, such as
fetching archive pages, asks `isPanelInUse`, which the Tools sheet does not change.

**Which layout.** Up to 767 px wide is compact. So is a touch screen up to 600 px
high whatever its width: a phone on its side is as wide as a small laptop but has no
room for the rail (`layoutFor`). On its side, the timeline and the tools share one
row and the sheet stands at the right (`shell.wide`). A short window with a mouse
keeps the rail.

The bar has five labeled buttons and never scrolls: Open, Search, Tools, Info and
the tool used last. Tools opens a sheet that names every tool by category. It
covers the active sheet while it is up, so closing it hands that sheet back and
choosing a tool replaces it. The last button puts its tool away and brings it
back in the same place, and stays the same tool after it is closed; Body info has its
own button and never takes that one. The sheet lists open tools first, each with a
close button.

Every layout marks a stowed tool differently from both a closed one and the one on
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
