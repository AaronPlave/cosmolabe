# Mission activity metadata

Activities are versioned metadata, independent of bodies, trajectory samples, lines, terrain and GPU loading. They use the existing simulation clock, event inspector and TimelineDock. No service is involved.

```json
{
  "activities": [{
    "version": 1, "id": "mission:lander:descent:1",
    "name": "Authored descent", "kind": "descent",
    "vehicle": "Lander", "body": "Moon", "mission": "Example",
    "temporality": "interval", "timeSystem": "UTC",
    "start": "2028-12-15T10:00:00Z", "end": "2028-12-15T10:07:10Z",
    "provenance": {
      "source": "mission-demo/schedule", "version": "1",
      "authority": "authored", "timing": "exact",
      "limitations": "Authored example, not observed or predicted flight operations."
    }
  }]
}
```

`kind` is flight, drive, hop, descent, landing, phase or other. `temporality: instant` requires equal start/end; intervals require end > start. Both edges of an instant seek its one epoch. ET inputs require finite numeric seconds past J2000 TDB and `timeSystem: ET`. UTC inputs require ISO timestamps ending in Z; the catalog loader uses furnished SPICE `str2et`, otherwise core's shared UTC/ET conversion. The returned records always contain ET bounds. The fallback has the same documented approximation as the existing simulation clock; metadata is not a clock calibration.

`enabled: false` retains records for discovery but disables selection, seeking and previous/next participation.

The collapsed timeline shows activity marks on the transport track. Select a mark to inspect the activity and jump to its epoch. Set `showInSummary: false` to omit an activity from the collapsed marks and picker. Streamed catalogs use the collapsed space for the transport, marks and kernel buffer. Cassini uses this setting on its mission phases to leave room for encounter marks. Expand the timeline for the full activity lanes, picker and previous/next navigation. The host API also uses the full activity list.

An optional `target` names the scene object to highlight alongside the vehicle on selection. Use the scene object's exact name. Object references remain metadata and their order has no effect on selection.

Stable IDs must be unique across loaded providers/catalogs. Required provenance is source URL/identifier, version, authority (observed/authored/estimated/inferred), timing (exact/estimated/bounded), and explicit limitations. Optional `uncertaintySeconds` is nonnegative. Optional mission/site/parent/group and `references` (trajectory, sourceSegment, location, viewpoint, objects) describe associations; no reference is required or implicitly executed. The vehicle/body IDs may precede the objects they name. A sourceSegment is a reference, not a request to load geometry.

Optional `outcome: { status: 'completed' | 'failed', reason? }` says how an activity ended; any other status, or an empty reason, is rejected. A failed activity keeps its true start and end (an aborted acquisition is not shortened to where it stopped). Without `outcome` the outcome is unknown, and the field stays absent in the records and the host API (`ScriptActivity.outcome`) rather than reading as completed.

Missing metadata means operations are unknown. An explicitly supplied empty list means no activities in that metadata, **not verified vehicle inactivity**. Gaps likewise say nothing about unrecorded operations. A bounded record is a discovery window, not a duration of motion; the UI labels this distinction. There is no extrapolation beyond records.

## Provider/importer recipe

Use inline catalog `activities`, or import external records in process and call `parseMissionActivities(specs, optionalUtcToEt)` then `universe.activities.replace(providerId, records)`. Validation is atomic. The store validates again, copies/freezes records, rejects collisions, publishes sorted immutable records and notifies `subscribe()` listeners. Replace the same owner to remove obsolete IDs; replace with an empty list to unload it. Universe disposal clears all records. Viewer subscriptions dispose when the renderer is unbound. No fetch or per-frame importer runs. Catalog `require` can compose an activity-only catalog with scene catalogs using the existing loader.

Deriving records from trajectories is appropriate only when the source explicitly establishes semantic identity and actual bounds. Never turn generic arcs, parked intervals, pose changes or line visibility into operations. Importers should version their semantic mapping and describe estimated clocks or coarse date bounds.

## Navigation and presentation

Order is start ET, end ET, then stable ID (codepoint order). Previous/next steps relative to a selected record within the filter, including ties and overlaps. Without a selected record in the filter, next means start strictly after the clock; previous means the last start at/before it. No wrapping. Selection does not seek, pause playback, alter the camera or change trajectories. Seeking uses an explicit edge and does not select or move the camera. UI chooser and previous/next actions compose selection, pause, seek and a fitted window with 10% padding (minimum 1 second). The Fit activity icon reapplies the same fit after manual timeline navigation. Selection updates event highlights and scene annotations. Activities without a target clear prior event highlights.

Expanded lanes keep each vehicle’s lanes together. A record’s `group` names its lane. Records without a group use their semantic kind. On desktop, navigation lives in the left gutter on the same row as its plot, aligned to the shared time axis. Narrow desktop gutters wrap the heading over their controls; phones stack navigation over full-width marks. Up to four rows separate overlaps; connected overflow on the fourth row is an explicit aggregate opening a picker of its exact members, even below the dense-window threshold; dense windows use at most 200 representative marks per lane, with counts. Dense-window aggregates keep their exact members and zoom into their time bin; once zooming cannot separate them (the window is already at its 2-second minimum, or more than 200 records fall within that span) they open a chooser of those members instead; small overlap aggregates open their exact members without selecting a representative or changing the clock. Exact records remain available in the chooser and host API. The compact picker opens a visible searchable menu with result count, empty state and selected indication, listing 200 matches at a time with a control to show more, so every member of a large group of same-named records stays reachable. Arrow keys/Enter select results; Escape dismisses the picker without clearing the activity selection. Compact mode uses one combined picker. Each expanded lane has a heading with the vehicle and its group or kind and a short selected name; dates appear as secondary menu text. UTC bounds/duration and a short source indication appear in the inspector. Details directly reveals full limitations, source identifiers and version strings; numeric ET remains in the records/API. Marks are laid out from the extent each is actually drawn at: an instant is a fixed diamond centered on its time, a bar is clipped to the window and at least 5 px wide. Drawn extents stay inside the axis: an instant or bar at either edge is drawn just inside it, while its true time bounds are unchanged. Point-like marks (instants, and intervals under 10 px) that would touch merge into one counted marker, widened to fit its count, whose chooser lists exactly its members; zooming in separates them. Rows are assigned after that merging, so no two marks on a row overlap. A name that does not fit its mark is drawn beside it only up to the next mark on its row or the axis end, and only when it can be read; otherwise it is truncated inside. The chooser shows each activity's UTC start (to the second, finer when listed activities would otherwise read alike), its duration as far as its timing is known (exact; “about … (estimated)”; or, for bounded records, “Actual duration unknown · within … window”, as in the inspector) and any failure. Failed activities use the error color, an alert icon (a failed instant is drawn as a warning triangle rather than a diamond), and say so in their accessible names, as do groups that contain them. Bounded discovery windows use a faint band with a low edge accent, distinct from filled operational intervals; the inspector states that drive duration is unknown. Per-frame playhead work uses cached range geometry and binary navigation; imports, sorting, overlap assignment and density binning are record/window-change work.

## Operational state in the Selected Body inspector

For a surface asset, the Selected Body inspector says whether it is flying, driving or landed from the vehicle's own activities, and its Reference, source & quality section says what that rests on.

- **Flying or driving:** an enabled interval of kind `flight`, `hop` or `descent` (flying) or `drive` (driving), with exact or estimated timing and no `failed` outcome, while it lasts. Without a position at that time nothing is asserted.
- **Landed:** a `landing` with exact or estimated timing and no `failed` outcome, or a flight, hop or descent whose `outcome` is `completed`, until the next motion activity starts. A flight that merely ended, or failed, followed by stillness is shown as stationary, with that reason, because it does not establish a landing. Ingenuity's flight records carry no landings or outcomes, so it reads as stationary between flights.
- **Inferred:** a bounded window, or the vehicle's type, only names the kind of motion when the trajectory shows it moving, and is marked inferred.
- **Motion only:** without such records the inspector says moving or stationary, from the body-fixed motion over ten seconds within continuous data.

Terrain clearance, camera distance and level of detail never decide it. Replacing or removing a host's activities updates the inspector at a paused time.

## Built-in source audit

- Ingenuity: all 72 entries from the pinned `data/ingenuity/flights_index.json`. Original MMGIS event epochs are unchanged. Observed horizontal maps coexist with estimated 3D reconstruction; approximate J2000 interpretation and uncalibrated clock drift remain explicit. These bounds are not certified telemetry.
- MoonFall: 12 named hops and 12 landing milestones, across Polaris A–D, from the existing authored `scripts/moonfall-schedule.mjs`. The schedule and waypoint geometry are preserved. **The repository generator explicitly says these are not the mission's plan. No mission-provided operational schedule was established.** These are the catalog demo’s explicitly authored mission activities, using its existing named sortie schedule rather than arbitrary curve segments. An audited mission-provided operational schedule would be needed before representing actual or predicted flight operations. They also exercise analytic waypoints and instant milestones.
- Curiosity: two genuine drive reports: Dingo Gap crossing (Sol 535 / February 6, 2014) and the 41.1 m westward drive (Sol 538 / February 9). [NASA's February 11 release](https://www.nasa.gov/missions/mars-science-laboratory/curiosity-rover/nasas-curiosity-drives-on-after-crossing-martian-dune/) establishes operations and dates, **not exact start/end times**. Curated UTC discovery windows extend one day before/after each reported date to accommodate the unspecified time zone. Actual duration and exact operational timestamps remain unknown; SPICE poses are not used to invent them. Terrain and localization work stay in #247/#295.
- `fixtures/mission-activities.json`: synthetic concurrent flight and rover drive, plus manual descent and landing with no associated trajectory or scene object. This is explicitly not real mission data.

Run `node scripts/build-mission-activities.mjs` for a metadata-only refresh. It never rebuilds terrain or trajectories. MoonFall's generator consumes the same authored schedule and importer. Refresh the metadata after regenerating Ingenuity source indexes.

## Migration

`trajectoryPlot.timelineLabel` remains schema-compatible but is deprecated and no longer discovers runtime activities. The old `trajectory-timeline.ts` functions are migration helpers only. There is deliberately no silent fallback that fabricates activities for a catalog without records. Third-party catalogs should add explicit records; existing trajectory evaluation and rendering are unchanged. No removal date is imposed until external consumers have migrated.
