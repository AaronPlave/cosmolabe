<script lang="ts">
  /** Shared Event Finder lifecycle, with question-oriented presentation for
   * numerical height searches. Typed definitions, scopes and navigation remain
   * owned by the common event state. */
  import { trajectorySourceWindow, trajectoryMetricAvailability } from '../lib/trajectory-analysis.svelte';
  import { analysis, eventResultCompleteness } from '../lib/analysis.svelte';
  import { Loader2, Search, Ban, Plus, Trash2, ArrowUp, ArrowDown, X, CircleHelp } from 'lucide-svelte';
  import { tick, untrack } from 'svelte';
  import * as Select from '$lib/components/ui/select/index.js';
  import * as Popover from '$lib/components/ui/popover';
  import { eventStart, eventDuration, estimateSurveySamples, isIntervalEvent, recommendedSurveyStep, siteSurveyBudgetFault, type GeometryEvent, type EventParamSpec } from '@cosmolabe/core';
  import { bodyChoices, vs, etToUtcString, getRenderer } from '../lib/viewer-state.svelte';
  import { toolDef } from '../lib/shell.svelte';
  import InstrumentPanel from './shell/InstrumentPanel.svelte';
  import EventDetails from './EventDetails.svelte';
  import SurfaceSiteParam from './SurfaceSiteParam.svelte';
  import EventMetricValue from './EventMetricValue.svelte';
  import { getSpice } from '../lib/loader';
  import { heightFieldBlur, heightFieldInput, heightFieldUnit, heightFieldView, heightToDisplay, type HeightField, type HeightUnit } from '../lib/height-units';
  import { rowOffset, virtualWindow } from '../lib/virtual-window';
  import {
    EVENT_KINDS, cancelSearch, ef, clearSelection, currentKind, resetForm, runSearch,
    selectEvent, previewEvent, removeConfiguredQuery, setKind, setParam, setRole, setSort, setStep, setWindow, resetWindow,
    currentConfiguredQuery, setCurrentQueryVisible,
    configuredEventQueries, createNewSearch, openConfiguredQuery, moveEventQuery,
    setConfiguredQueryEnabled, setConfiguredQueryVisible, isSelectedEvent, currentSearchUnavailable,
    useAvailableWindow, windowOutsideUsable, ensureCoverageCurrent, setDistanceMode, formGroundTrackUnsupported, formTargetNonspherical,
  } from '../lib/event-finder.svelte';
  import {
    DISTANCE_FINDS, DISTANCE_OWNED_PARAMS, EVENT_FAMILIES, distanceMode, familyDefaultKind, familyOfKind, unfamiliarKinds,
    type DistanceFind, type DistanceFrom, type EventFamily,
  } from '../lib/event-families';
  import {
    eventSummary, faultMessage, formatKm, formatMetric, formatSeconds, metricSeekTitle, headlineMetric, missingRoles,
    eventContainsTime, sortEvents, sortMetricLabel,
  } from '../lib/event-query';

  interface Props {
    onClose: () => void;
  }

  let { onClose }: Props = $props();
  /** Height fields typed in metres or km; stored in km. */
  const HEIGHT_KEYS = ['thresholdKm', 'candidateThresholdKm', 'minProminenceKm'];
  let heightFields = $state<Record<string, HeightField>>({});
  // A different search starts its fields afresh, in the unit its values read best in.
  $effect(() => { void ef.form; heightFields = {}; });

  // The form is built from the catalog's own time span, which is not known
  // until a scene has loaded — so it is built on mount, not at module scope.
  $effect(() => {
    if (!ef.form && !ef.restoring) resetForm();
  });

  // Kernels dropped into the running scene change what can be computed. The
  // effect runs on mount too, so kernels dropped while this panel was closed
  // are caught when it reopens; the check itself lives with the state.
  $effect(() => {
    void vs.kernelCount;
    void analysis.reference.abcorr;
    untrack(ensureCoverageCurrent);
  });

  let advancedOpen = $state(false);
  let editWindow = $state(false);
  const heightMetrics = [
    { value: 'heightAbovePhysicalTerrain', label: 'terrain clearance' },
    { value: 'radialHeightAboveReferenceSphere', label: 'height above reference sphere' },
    { value: 'heightAboveReferenceEllipsoid', label: 'height above reference ellipsoid' },
  ];
  const heightMetricLabels: Record<string, string> = {
    heightAbovePhysicalTerrain: 'Terrain clearance (AGL)',
    radialHeightAboveReferenceSphere: 'Above reference sphere',
    heightAboveReferenceEllipsoid: 'Above reference ellipsoid',
  };
  const findButtonLabels: Record<string, string> = {
    maximum: 'Find highest', minimum: 'Find lowest', 'local-maximum': 'Find peaks', 'local-minimum': 'Find valleys', above: 'Find spans above', below: 'Find spans below',
  };
  /** "Peak clearance", "Lowest height": what a span's own extreme measures. */
  function spanExtremeLabel(span: NonNullable<GeometryEvent['trajectoryInterval']>): string {
    return `${span.condition === 'above' ? 'Peak' : 'Lowest'} ${span.metric === 'heightAbovePhysicalTerrain' ? 'clearance' : 'height'}`;
  }
  function spanPartial(span: NonNullable<GeometryEvent['trajectoryInterval']>): string {
    // Data gaps are explained once for the whole search (sourceEdgeSpans); a row says only where it is cut.
    const gapStart = span.startBoundary.kind === 'data-gap', gapEnd = span.endBoundary.kind === 'data-gap';
    const at = (b: typeof span.startBoundary, edge: string) => b.kind === 'budget' ? `${edge} at the work limit` : null;
    const startCut = span.startBoundary.gap === 'unevaluated' ? 'starts right after a stretch where the height is unavailable' : 'starts where source data starts';
    const endCut = span.endBoundary.gap === 'unevaluated' ? 'ends right before a stretch where the height is unavailable' : 'ends where source data stops';
    const reasons = [gapStart ? startCut : null, gapEnd ? endCut : null,
      at(span.startBoundary, 'starts'), at(span.endBoundary, 'ends'), span.partialReasons?.includes('undersampled') ? 'sampled more coarsely than requested' : null,
      span.partialReasons?.includes('unknown-coverage') ? 'the source does not say which times it covers' : null].filter(Boolean);
    return `Partial: ${reasons.join(', ') || 'incomplete coverage'}`;
  }
  function heightReference(result: { metric: string; body: string }): string {
    return result.metric === 'heightAbovePhysicalTerrain'
      ? result.body === 'Moon' ? 'above lunar terrain' : `above terrain on ${result.body}`
      : result.metric === 'radialHeightAboveReferenceSphere' ? `above ${result.body} reference sphere` : `above ${result.body} reference ellipsoid`;
  }

  let availableActivities = $derived(vs.activities.filter(a => a.enabled !== false && a.body === form?.bodies.center && (!form?.bodies.observer || a.vehicle === form.bodies.observer) && (!form?.params.activityKind || form.params.activityKind === 'all' || a.kind === form.params.activityKind) && a.start <= (form?.endEt ?? Infinity) && a.end >= (form?.startEt ?? -Infinity)));
  const visibleParam = (param: EventParamSpec) => !param.when || param.when.values.includes(form?.params[param.when.key] ?? '');
  let incomplete = $derived(ef.events.some(event => (event.trajectoryAnalysis ?? event.trajectoryInterval)?.coverage === 'partial'));
  let spanResults = $derived(ef.events.some(event => !!event.trajectoryInterval));
  /** Distinct searched intervals with partial results, not one entry per result. */
  let partialScopes = $derived.by(() => {
    const seen = new Map<string, { object: string; start: number; end: number; source: string; terrain: string | null }>();
    for (const event of ef.events) {
      const result = event.trajectoryAnalysis ?? event.trajectoryInterval;
      if (!result || result.coverage !== 'partial') continue;
      const key = `${result.object}\u0000${result.window.start}\u0000${result.window.end}`;
      if (!seen.has(key)) seen.set(key, { object: result.object, start: result.window.start, end: result.window.end, source: result.source.id ?? 'identity unknown', terrain: result.terrain?.id ?? null });
    }
    return [...seen.values()];
  });
  /** Spans cut at a data gap, by cause; explained once, not on every row. A gap
   * without a recorded cause (an older saved result) is described generically. */
  const gapCauses = (span: NonNullable<GeometryEvent['trajectoryInterval']>) => [span.startBoundary, span.endBoundary].filter(b => b.kind === 'data-gap').map(b => b.gap ?? 'unknown');
  let sourceEdgeSpans = $derived(ef.events.filter(event => event.trajectoryInterval && gapCauses(event.trajectoryInterval).includes('source-coverage')).length);
  let unevaluatedEdgeSpans = $derived(ef.events.filter(event => event.trajectoryInterval && gapCauses(event.trajectoryInterval).some(c => c !== 'source-coverage')).length);
  // Stretches the search could not examine, kept with its results (#471 review).
  let searchedGaps = $derived.by(() => { void analysis.eventResultRuns; return ef.configuredId && !ef.running ? eventResultCompleteness(ef.configuredId) : null; });
  const gapReason = (message: string) => message.replace(/^Not searched ET [^:]*:\s*/, '');
  let kind = $derived(currentKind());
  let form = $derived(ef.form);
  let heightFind = $derived(String(form?.params.extremum ?? 'maximum'));
  let findOptions = $derived.by(() => { const spec = kind.params?.find(p => p.key === 'extremum'); return spec?.kind === 'choice' ? spec.options : []; });
  let multiEvent = $derived(!['maximum', 'minimum'].includes(heightFind));
  let heightSearchFaults = $derived(searchedGaps && !searchedGaps.complete ? searchedGaps.gaps.filter(gap => gap.code !== 'invalid-params') : []);
  /** Display order is a view concern: the search's own order is chronological. */
  let shownEvents = $derived(sortEvents(ef.events, ef.sort));
  let mixedTemporality = $derived(
    ef.events.some(isIntervalEvent) && ef.events.some((event) => !isIntervalEvent(event)),
  );
  let metricSortLabel = $derived(sortMetricLabel(ef.events));
  let unfilledRoles = $derived(form ? missingRoles(kind, form) : []);
  let configured = $derived(currentConfiguredQuery());
  let configuredQueries = $derived(configuredEventQueries());
  /** Why this scene cannot search at all — a stated policy, not a failed search. */
  let unavailable = $derived.by(() => { void terrainReadiness; return currentSearchUnavailable(); });
  let sourceWindow = $derived.by(() => { void vs.kernelCount; void vs.bodies; return kind.engine === 'trajectory-analysis' ? trajectorySourceWindow(form?.bodies.center, form?.bodies.observer) : null; });
  // TerrainManager has no readiness event. Observe a small primitive snapshot
  // on the existing renderer tick; expensive form derivation only propagates
  // when metadata/frame/source status changes, not on every rendered frame.
  let terrainReadiness = $derived.by(() => {
    void vs.frameTick;
    if (kind.engine !== 'trajectory-analysis') return '';
    const terrain = getRenderer()?.getBodyMesh(form?.bodies.center ?? '');
    return JSON.stringify([terrain?.terrainFrameAvailability, terrain?.terrainDatum,
      terrain?.terrainSourceId, terrain?.terrainSourceRevision]);
  });
  let metricAvailability = $derived.by(() => { void terrainReadiness; void vs.kernelRevision; void vs.bodies; return kind.engine === 'trajectory-analysis' ? trajectoryMetricAvailability(form?.bodies.center, form?.params.frame, form?.params.radiusKm) : {}; });
  let metricUnavailable = $derived(metricAvailability[form?.params.metric ?? ''] ?? null);
  let canSearch = $derived(!!form && unfilledRoles.length === 0 && !ef.running && !unavailable && !metricUnavailable && !ef.restoring);
  let coverage = $derived(ef.coverage);
  /** The bodies the suggestion is about, in the kind's role order: "Mars ↔ Earth". */
  let coverageSubject = $derived(
    form
      ? [...new Set(kind.roles.map((r) => form.bodies[r.role]).filter((b): b is string => !!b))]
          .map(titleCase)
          .join(' ↔ ')
      : '',
  );
  /** Parts of the current window no usable range covers; empty when it is fine. */
  let outside = $derived(form && coverage ? windowOutsideUsable() : []);
  let availableIndex = $derived(coverage?.windows.findIndex(isCurrentWindow) ?? -1);
  let windowSelection = $derived(
    ef.windowSource === 'available'
      ? availableIndex >= 0 ? `available:${availableIndex}` : 'custom'
      : ef.windowSource,
  );

  function titleCase(name: string): string {
    return name === name.toUpperCase() ? name.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : name;
  }

  function utc(et: number): string {
    return etToUtcString(et).replace(' UTC', '');
  }

  function compactRange(start: number, end: number): string {
    const from = utc(start);
    const to = utc(end);
    if (from.slice(0, 10) !== to.slice(0, 10)) return `${from.slice(0, 10)} → ${to.slice(0, 10)}`;
    if (from.slice(0, 16) === to.slice(0, 16)) return `${from.slice(0, 19)} → ${to.slice(11, 19)}`;
    return `${from.slice(0, 16)} → ${to.slice(11, 16)}`;
  }

  function isCurrentWindow(w: { start: number; end: number }): boolean {
    return !!form && form.startEt === w.start && form.endEt === w.end;
  }
  let resultsListEl = $state<HTMLDivElement>();

  // Long result lists (thousands of peaks) mount only the rows near the view;
  // spacers keep the scroll range, and sorting, selection and order are the whole list's.
  const VIRTUAL_MIN = 150, ROW_ESTIMATE = 76, ROW_GAP = 4, OVERSCAN = 800;
  const rowKey = (event: GeometryEvent) => `${event.queryId}\u0000${event.id}`;
  const measuredRows = new Map<string, number>();
  let measureVersion = $state(0);
  let scrollVersion = $state(0);
  let virtual = $derived(shownEvents.length > VIRTUAL_MIN);
  let rowHeights = $derived.by(() => { void measureVersion; return shownEvents.map(event => measuredRows.get(rowKey(event)) ?? ROW_ESTIMATE + ROW_GAP); });
  let listWindow = $derived.by(() => {
    void scrollVersion;
    const list = resultsListEl, scroller = list?.closest<HTMLElement>('.instrument-body');
    if (!virtual) return { first: 0, last: shownEvents.length, top: 0, bottom: 0 };
    // Before the list is in the page, mount only a screenful: rendering every
    // row once (thousands) left their nodes and listeners behind.
    if (!list || !scroller) {
      const last = Math.min(shownEvents.length, 40);
      return { first: 0, last, top: 0, bottom: rowOffset(rowHeights, shownEvents.length) - rowOffset(rowHeights, last) };
    }
    const listTop = list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    return virtualWindow(rowHeights, scroller.scrollTop - listTop, scroller.scrollTop - listTop + scroller.clientHeight, OVERSCAN);
  });
  let windowedEvents = $derived(virtual ? shownEvents.slice(listWindow.first, listWindow.last) : shownEvents);
  // A derived value is recomputed only when something reads it, and keeps its
  // last value until then. Once the list is hidden (its search deleted or
  // cleared), nothing reads these, so they would keep the old results alive,
  // thousands of them for a raw height search (#338). Reading them here lets
  // them drop the old arrays as soon as the results change.
  $effect(() => { void shownEvents; void windowedEvents; });
  $effect(() => {
    const scroller = resultsListEl?.closest<HTMLElement>('.instrument-body');
    if (!scroller) return;
    const bump = () => { scrollVersion++; };
    scroller.addEventListener('scroll', bump, { passive: true });
    const resized = new ResizeObserver(bump);
    resized.observe(scroller);
    return () => { scroller.removeEventListener('scroll', bump); resized.disconnect(); };
  });
  /** Records a mounted row's height so the spacers stay exact. */
  function measureRow(node: HTMLElement, key: string) {
    let current = key;
    const observer = new ResizeObserver(() => {
      const height = node.offsetHeight + ROW_GAP;
      if (measuredRows.get(current) !== height) { measuredRows.set(current, height); measureVersion++; }
    });
    observer.observe(node);
    return { update(next: string) { current = next; }, destroy() {
      observer.disconnect();
      // A focused row scrolled out of the window: the list keeps focus, and the
      // keys carry on from the same result.
      if (node.contains(document.activeElement)) queueMicrotask(() => resultsListEl?.focus({ preventScroll: true }));
    } };
  }

  // Keyboard: the list is one tab stop (the focused, else selected, else first
  // shown row); arrows, Page Up/Down, Home and End move through the whole list,
  // mounting rows beyond the window as they go.
  let focusKey = $state<string | null>(null);
  let tabStop = $derived.by(() => {
    const mounted = new Set(windowedEvents.map(rowKey));
    const selected = ef.selectedId && ef.selectedQueryId ? `${ef.selectedQueryId}\u0000${ef.selectedId}` : null;
    return [focusKey, selected].find(key => key && mounted.has(key)) ?? (windowedEvents[0] ? rowKey(windowedEvents[0]) : null);
  });
  /** Scrolls a row of the whole list into the window (so it is mounted, and
   * the tab stop), and focuses it when asked. */
  async function revealRow(index: number, focus: boolean) {
    const event = shownEvents[index];
    if (!event) return;
    const key = rowKey(event);
    focusKey = key;
    const list = resultsListEl, scroller = list?.closest<HTMLElement>('.instrument-body');
    if (virtual && list && scroller && (index < listWindow.first || index >= listWindow.last)) {
      const listTop = list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      scroller.scrollTop = listTop + rowOffset(rowHeights, index) - scroller.clientHeight / 3;
      untrack(() => { scrollVersion++; });
    }
    await tick();
    const row = [...(resultsListEl?.querySelectorAll<HTMLElement>('[data-row-key]') ?? [])].find(el => el.dataset.rowKey === key);
    if (focus) row?.querySelector<HTMLElement>('.event-result')?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest' });
  }
  const focusRow = (index: number) => revealRow(index, true);
  function listKeydown(e: KeyboardEvent) {
    if (!['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End'].includes(e.key)) return;
    const target = e.target as HTMLElement;
    // Only from a row's own button, or the list itself holding focus for one.
    if (target !== resultsListEl && !target.classList.contains('event-result')) return;
    const from = focusKey ? shownEvents.findIndex(event => rowKey(event) === focusKey) : -1;
    const scroller = resultsListEl?.closest<HTMLElement>('.instrument-body');
    const page = Math.max(1, Math.floor((scroller?.clientHeight ?? 0) / (ROW_ESTIMATE + ROW_GAP)));
    const last = shownEvents.length - 1;
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : e.key === 'PageDown' ? page : -page;
    const to = e.key === 'Home' ? 0 : e.key === 'End' ? last : Math.max(0, Math.min(last, (from < 0 ? listWindow.first : from) + step));
    e.preventDefault();
    void focusRow(to);
  }
  $effect(() => {
    const list = resultsListEl;
    if (!list) return;
    list.addEventListener('keydown', listKeydown);
    return () => list.removeEventListener('keydown', listKeydown);
  });
  // A new sort order keeps the same result as the list's place, wherever it
  // now is: revealed (and the tab stop), and focused if the list had focus.
  $effect(() => {
    void ef.sort;
    const key = untrack(() => focusKey);
    if (!key) return;
    const index = untrack(() => shownEvents.findIndex(event => rowKey(event) === key));
    // Untracked: the reveal reads the scroll window, and must not re-run on every scroll.
    if (index >= 0) untrack(() => { void revealRow(index, !!resultsListEl?.contains(document.activeElement)); });
  });
  /** Measurement details are mounted only while their disclosure is open. */
  let openDetails = $state(new Set<string>());
  function toggleDetails(key: string, open: boolean) {
    const next = new Set(openDetails);
    if (open) next.add(key); else next.delete(key);
    openDetails = next;
  }

  // Scene and timeline markers can select a result outside the list's current
  // scroll window. Reveal its row so the time jump has an obvious explanation.
  $effect(() => {
    const selectedId = ef.selectedId;
    const queryId = ef.selectedQueryId;
    // Only when the list is showing the selection's own query.
    if (!selectedId || queryId !== ef.configuredId) return;
    // A windowed list may not have the selected row mounted: scroll to where it is first.
    const index = untrack(() => virtual ? shownEvents.findIndex(event => event.id === selectedId && event.queryId === queryId) : -1);
    if (index >= 0 && (index < untrack(() => listWindow.first) || index >= untrack(() => listWindow.last))) {
      const list = resultsListEl, scroller = list?.closest<HTMLElement>('.instrument-body');
      if (list && scroller) {
        const listTop = list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
        scroller.scrollTop = listTop + rowOffset(untrack(() => rowHeights), index) - scroller.clientHeight / 3;
        untrack(() => { scrollVersion++; });
      }
    }
    void tick().then(() => {
      if (ef.selectedId !== selectedId || ef.selectedQueryId !== queryId) return;
      const list = resultsListEl;
      const selected = list?.querySelector<HTMLElement>('.event-result.selected');
      if (!list || !selected) return;
      const scroller = list.closest<HTMLElement>('.instrument-body');
      if (!scroller) return;
      const listBox = scroller.getBoundingClientRect();
      const rowBox = selected.getBoundingClientRect();
      if (rowBox.top < listBox.top) scroller.scrollTop -= listBox.top - rowBox.top;
      else if (rowBox.bottom > listBox.bottom) scroller.scrollTop += Math.min(rowBox.bottom - listBox.bottom, rowBox.top - listBox.top);
    });
  });
  /** Four families, then any registered kind no family covers (offered on its own). */
  const familyItems = [
    ...EVENT_FAMILIES.map(f => ({ value: f.id as string, label: f.label, description: f.description })),
    ...unfamiliarKinds(EVENT_KINDS).map(k => ({ value: `kind:${k.kind}`, label: k.label, description: '' })),
  ];
  let familyValue = $derived(familyOfKind(ef.kind) ?? `kind:${ef.kind}`);
  function chooseFamily(value: string) {
    if (value === familyValue) return;
    setKind(value.startsWith('kind:') ? value.slice(5) : familyDefaultKind(value as EventFamily));
  }
  /** The Distance controls for the current query; null outside the Distance family. */
  let distance = $derived(form ? distanceMode(ef.kind, form.params) : null);
  function chooseDistance(from: DistanceFrom, find: DistanceFind) {
    setDistanceMode(from, find);
  }
  /** Labels the Distance family presents differently from the kind's own (the kind's Find is our Report). */
  function paramLabel(param: EventParamSpec): string {
    return distance && param.key === 'scope' ? 'Report' : param.key === 'maxRangeKm' ? 'Max distance' : param.label;
  }
  function optionLabel(param: EventParamSpec, option: { value: string; label: string }): string {
    // A limb is placed from the target's mean radius: approximate unless the target is a sphere.
    if (param.key === 'reference' && option.value !== 'center' && formTargetNonspherical(form)) return `${option.label} · approximate`;
    if (!distance || param.key !== 'scope') return option.label;
    const word = distance.find === 'farthest' ? 'maximum' : 'minimum';
    return option.value === 'global' ? `Overall ${word} only` : `Every local ${word} (each pass)`;
  }

  /** Window fields are edited as UTC text and only committed when they parse. */
  let startText = $state('');
  let endText = $state('');
  let startBad = $state(false);
  let endBad = $state(false);

  $effect(() => {
    if (!form) return;
    startText = etToUtcString(form.startEt).replace(' UTC', '');
    endText = etToUtcString(form.endEt).replace(' UTC', '');
  });

  function parseUtc(text: string): number | null {
    const spice = getSpice();
    if (!spice) return null;
    try {
      const et = spice.str2et(text.trim());
      return Number.isFinite(et) ? et : null;
    } catch {
      return null;
    }
  }

  function commitStart() {
    // Leaving the field untouched must not re-parse its truncated display text:
    // that would pin the window and move it by the dropped fraction of a second.
    if (form && startText === utc(form.startEt)) { startBad = false; return; }
    const et = parseUtc(startText);
    startBad = et === null;
    if (et !== null && form) setWindow(et, form.endEt);
  }

  function commitEnd() {
    if (form && endText === utc(form.endEt)) { endBad = false; return; }
    const et = parseUtc(endText);
    endBad = et === null;
    if (et !== null && form) setWindow(form.startEt, et);
  }

  function chooseWindow(value: string) {
    startBad = false;
    endBad = false;
    editWindow = value === 'custom';
    if (value === 'source' && sourceWindow) {
      setWindow(sourceWindow.start, sourceWindow.end);
      ef.windowSource = 'custom';
    } else if (value.startsWith('available:')) {
      useAvailableWindow(Number(value.slice('available:'.length)));
    } else if (value === 'visible') {
      setWindow(vs.scrubMin, vs.scrubMax);
      ef.windowSource = 'visible';
    } else if (value === 'catalog') {
      setWindow(vs.scrubBaseMin, vs.scrubBaseMax);
      ef.windowSource = 'catalog';
    } else if (value === 'suggested') {
      resetWindow();
    } else if (value === 'custom') {
      ef.windowSource = 'custom';
    }
  }

  /** For a site search over the evaluation limit, the shortest round step that fits it; null otherwise. */
  let fittingStep = $derived(form && kind.engine === 'site-analysis' && form.endEt > form.startEt && form.step > 0
    && siteSurveyBudgetFault({ start: form.startEt, end: form.endEt }, form.step)
    ? recommendedSurveyStep({ start: form.startEt, end: form.endEt }) : null);

  const STEP_PRESETS = [
    { label: '0.01 s', seconds: .01 },
    { label: '0.1 s', seconds: .1 },
    { label: '1 s', seconds: 1 },
    { label: '1 min', seconds: 60 },
    { label: '10 min', seconds: 600 },
    { label: '1 hr', seconds: 3600 },
    { label: '6 hr', seconds: 21600 },
    { label: '1 day', seconds: 86400 },
  ];

  function eventTime(event: GeometryEvent): string {
    return etToUtcString(eventStart(event)).replace(' UTC', '');
  }
</script>

<InstrumentPanel key="events" title="Event finder" width={toolDef('events').width} {onClose}>

  {#if unavailable && !metricUnavailable && (!coverage || coverage.status === 'unknown' || (coverage.status === 'available' && outside.length === 0))}
    <p class="event-unavailable ui-helper mb-2" role="note">{unavailable.message}</p>
  {/if}

  <!-- Event family: four user-facing questions over the registered kinds.
       The Distance family's From/Find controls below choose among its kinds. -->
  <div class="flex items-center gap-2 mb-1.5">
    <span class="ui-label w-20 shrink-0">Event</span>
    <Select.Root
      type="single"
      items={familyItems}
      value={familyValue}
      onValueChange={chooseFamily}
    >
      <Select.Trigger size="sm" class="ui-control min-w-0 flex-1 rounded border-border bg-surface-3 px-2 text-text-primary" data-testid="event-family">
        <Select.Value placeholder="Select event type" />
      </Select.Trigger>
      <Select.Content align="start" class="w-[320px] max-w-[calc(100cqw-24px)] rounded-md border border-border bg-panel p-1">
        {#each familyItems as item (item.value)}
          <Select.Item value={item.value} label={item.label} class="event-kind-option items-start py-1.5 pr-8 [&>span:last-child]:items-start [&>span:last-child]:whitespace-normal">
            <div class="flex min-w-0 flex-col">
              <span class="event-kind-label ui-body font-medium text-text-primary">{item.label}</span>
              <span class="event-kind-description ui-helper whitespace-normal">{item.description}</span>
            </div>
          </Select.Item>
        {/each}
      </Select.Content>
    </Select.Root>
    <Popover.Root>
      <Popover.Trigger class="text-text-muted hover:text-text-primary cursor-pointer" aria-label="About this search">
        <CircleHelp size={12} />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content side="bottom" align="end" sideOffset={6} class="w-72 max-w-[calc(100cqw-24px)] p-3 ui-helper">
          <p class="font-medium text-text-primary">{kind.label}</p>
          <p class="mt-1">{kind.description}</p>
          {#if kind.resultNotice}<p class="mt-2">{kind.resultNotice}</p>{/if}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  </div>

  {#if form}
    {#if kind.engine === 'trajectory-analysis'}
      <!-- What to find, then its threshold, then what height means: three
           separate questions rather than one combined list. -->
      <div class="flex items-center gap-2 mb-1.5">
        <label for="event-height-find" class="ui-label w-20 shrink-0">Find</label>
        <select id="event-height-find" class="ui-control min-w-0 flex-1 bg-surface-3 text-text-primary border border-border rounded px-1.5 py-1"
          value={heightFind}
          onchange={(e) => setParam('extremum', e.currentTarget.value)}>
          {#each findOptions as option}
            <option value={option.value}>{option.label}</option>
          {/each}
        </select>
      </div>
      {#each (kind.params ?? []).filter(p => HEIGHT_KEYS.includes(p.key) && visibleParam(p)) as param}
        {@render heightParameter(param)}
      {/each}
      <div class="flex items-center gap-2 mb-1.5">
        <label for="event-height-metric" class="ui-label w-20 shrink-0">Height</label>
        <select id="event-height-metric" class="ui-control min-w-0 flex-1 bg-surface-3 text-text-primary border border-border rounded px-1.5 py-1"
          value={form.params.metric}
          onchange={(e) => setParam('metric', e.currentTarget.value)}>
          {#each heightMetrics as metric}
            <option value={metric.value} disabled={!!metricAvailability[metric.value]} title={metricAvailability[metric.value] ?? ''}>{heightMetricLabels[metric.value]}{metricAvailability[metric.value] ? ' (unavailable)' : ''}</option>
          {/each}
        </select>
      </div>
    {/if}
    {#snippet rolePicker(role: (typeof kind.roles)[number], label: string)}
      <div class="flex items-center gap-2 mb-1.5">
        <label for={`event-body-${role.role}`} class="ui-label w-20 shrink-0">{label}</label>
        <select
          class="ui-control min-w-0 flex-1 bg-surface-3 text-text-primary border border-border rounded px-1.5 py-1 cursor-pointer outline-none"
          id={`event-body-${role.role}`}
          value={form!.bodies[role.role] ?? ''}
          onchange={(e) => setRole(role.role, (e.target as HTMLSelectElement).value)}
        >
          <option value="">{role.emptyLabel ?? 'Select body...'}</option>
          {#if form.bodies[role.role] && !bodyChoices(true).some((body) => body.name === form.bodies[role.role])}
            <!-- A SPICE-only body, e.g. a declared default the catalog does not list. -->
            <option value={form.bodies[role.role]}>{form.bodies[role.role]}</option>
          {/if}
          {#each bodyChoices(role.role === 'observer' && kind.engine !== 'trajectory-analysis') as body}
            <option value={body.name}>{body.name}{body.name === vs.trackedBodyName ? ' (tracked)' : ''}</option>
          {/each}
        </select>
      </div>
    {/snippet}
    {#if distance}
      <!-- Distance: one form over four kinds. From and Find choose the kind;
           only the options that apply to the chosen From are offered. -->
      <div class="flex items-center gap-2 mb-1.5">
        <label for="event-distance-from" class="ui-label w-20 shrink-0">From</label>
        <select id="event-distance-from" data-testid="event-distance-from"
          class="ui-control min-w-0 flex-1 bg-surface-3 text-text-primary border border-border rounded px-1.5 py-1 cursor-pointer outline-none"
          value={distance.from}
          onchange={(e) => chooseDistance((e.target as HTMLSelectElement).value as DistanceFrom, distance!.find)}>
          <option value="body">Body center</option>
          <option value="site">Surface site</option>
        </select>
      </div>
      {#if distance.from === 'body'}
        {@render rolePicker(kind.roles.find(r => r.role === 'observer')!, 'Body')}
      {:else}
        <div class="flex items-center gap-2 mb-1.5">
          <label for="event-param-site" class="ui-label w-20 shrink-0" title={kind.params?.find(p => p.key === 'site')?.help}>Site</label>
          <SurfaceSiteParam id="event-param-site" value={form.params.site} onchange={(json) => setParam('site', json)} />
        </div>
      {/if}
      {@render rolePicker(kind.roles.find(r => r.role === 'target')!, 'Target')}
      <div class="flex items-center gap-2 mb-1.5">
        <label for="event-param-metric" class="ui-label w-20 shrink-0" title={kind.params?.find(p => p.key === 'metric')?.help ?? 'Center-to-center distance between the two bodies.'}>Distance</label>
        {#if distance.from === 'site'}
          <select id="event-param-metric"
            class="ui-control min-w-0 flex-1 bg-surface-3 text-text-primary border border-border rounded px-1.5 py-1 cursor-pointer outline-none"
            value={form.params.metric ?? 'slant-range'}
            onchange={(e) => setParam('metric', (e.target as HTMLSelectElement).value)}>
            <option value="slant-range">Slant range (site → target center)</option>
            <option value="ground-track" disabled={!!formGroundTrackUnsupported(form)} title={formGroundTrackUnsupported(form)}>Ground-track distance{formGroundTrackUnsupported(form) ? ' (not for this shape)' : ''}</option>
          </select>
        {:else}
          <span class="ui-body min-w-0 flex-1 px-1.5 text-text-secondary" id="event-param-metric">Center to center</span>
        {/if}
      </div>
      <div class="flex items-center gap-2 mb-1.5">
        <label for="event-distance-find" class="ui-label w-20 shrink-0">Find</label>
        <select id="event-distance-find" data-testid="event-distance-find"
          class="ui-control min-w-0 flex-1 bg-surface-3 text-text-primary border border-border rounded px-1.5 py-1 cursor-pointer outline-none"
          value={distance.find}
          onchange={(e) => chooseDistance(distance!.from, (e.target as HTMLSelectElement).value as DistanceFind)}>
          {#each DISTANCE_FINDS as option (option.value)}
            <option value={option.value} disabled={distance.from === 'site' && !option.site} title={distance.from === 'site' && !option.site ? 'Body pairs only' : ''}>{option.label}{distance.from === 'site' && !option.site ? ' (body pairs only)' : ''}</option>
          {/each}
        </select>
      </div>
    {:else}
      <!-- Bodies, one picker per role the kind declares -->
      {#each kind.engine === 'trajectory-analysis' ? [...kind.roles].reverse() : kind.roles as role}
        {@render rolePicker(role, kind.engine === 'trajectory-analysis' ? role.role === 'observer' ? 'Object' : 'Relative to' : role.label)}
      {/each}
    {/if}

    {#snippet heightParameter(param: EventParamSpec)}
      <!-- Heights are stored in km; metres or km can be typed. -->
      {@const view = heightFieldView(form.params[param.key], heightFields[param.key])}
      {@const unit = view.unit}
      <div class="flex items-center gap-2 mb-1.5">
        <label for={`event-param-${param.key}`} class="ui-label w-20 shrink-0" title={param.help}>{param.label}</label>
        <input id={`event-param-${param.key}`}
          type="number"
          class="ui-control min-w-0 flex-1 bg-surface-3 text-text-primary border border-border rounded px-1.5 py-1 font-mono outline-none"
          placeholder={param.kind === 'number' && param.required === false ? 'optional' : ''}
          min={param.kind === 'number' && param.min !== undefined ? Number(heightToDisplay(String(param.min), unit)) : undefined}
          value={view.text}
          oninput={(e) => { const next = heightFieldInput((e.target as HTMLInputElement).value, form.params[param.key], heightFields[param.key]); heightFields[param.key] = next.field; setParam(param.key, next.km); }}
          onblur={() => { heightFields[param.key] = heightFieldBlur(heightFields[param.key]); }}
        />
        <select aria-label={`${param.label} unit`} class="ui-control bg-surface-3 text-text-primary border border-border rounded px-1 py-1"
          value={unit}
          onchange={(e) => { heightFields[param.key] = heightFieldUnit((e.target as HTMLSelectElement).value as HeightUnit); }}>
          <option value="m">m</option>
          <option value="km">km</option>
        </select>
      </div>
    {/snippet}
    {#snippet parameter(param: EventParamSpec)}
      <div class="flex items-center gap-2 mb-1.5">
        <label for={`event-param-${param.key}`} class="ui-label w-20 shrink-0" title={param.help}>{paramLabel(param)}</label>
        {#if param.kind === 'activities'}
          <select id={`event-param-${param.key}`} multiple size={Math.min(5, Math.max(2, availableActivities.length))}
            class="ui-control min-w-0 flex-1 bg-surface-3 border border-border rounded px-1.5"
            onchange={(e) => setParam(param.key, JSON.stringify([...((e.target as HTMLSelectElement).selectedOptions)].map(option => option.value)))}>
            {#each availableActivities as activity}
              <option value={activity.id} selected={(JSON.parse(form!.params[param.key] || '[]') as string[]).includes(activity.id)}>{activity.vehicle} — {activity.name}</option>
            {/each}
          </select>
        {:else if param.kind === 'choice'}
          <select id={`event-param-${param.key}`}
            class="ui-control min-w-0 flex-1 bg-surface-3 text-text-primary border border-border rounded px-1.5 py-1 cursor-pointer outline-none"
            value={form.params[param.key] ?? ''}
            onchange={(e) => setParam(param.key, (e.target as HTMLSelectElement).value)}
          >
            {#each param.options as option}
              <option value={option.value} disabled={param.key === 'metric' && !!metricAvailability[option.value]} title={param.key === 'metric' ? metricAvailability[option.value] ?? '' : ''}>{optionLabel(param, option)}{param.key === 'metric' && metricAvailability[option.value] ? ' (unavailable)' : ''}</option>
            {/each}
          </select>
        {:else if param.kind === 'boolean'}
          <input id={`event-param-${param.key}`}
            type="checkbox"
            class="accent-accent"
            checked={form.params[param.key] === 'true'}
            onchange={(e) => setParam(param.key, (e.target as HTMLInputElement).checked ? 'true' : 'false')}
          />
        {:else if param.kind === 'surface-site'}
          <SurfaceSiteParam id={`event-param-${param.key}`} value={form.params[param.key]} onchange={(json) => setParam(param.key, json)} />
        {:else if param.kind === 'text'}
          <input id={`event-param-${param.key}`}
            type="text"
            class="ui-control min-w-0 flex-1 bg-surface-3 text-text-primary border border-border rounded px-1.5 py-1 outline-none"
            placeholder={param.required === false ? 'declared by source' : ''}
            value={form.params[param.key] ?? ''}
            oninput={(e) => setParam(param.key, (e.target as HTMLInputElement).value)}
          />
        {:else}
          <input id={`event-param-${param.key}`}
            type="number"
            class="ui-control min-w-0 flex-1 bg-surface-3 text-text-primary border border-border rounded px-1.5 py-1 font-mono outline-none"
            placeholder={param.required === false ? 'optional' : ''}
            min={param.min}
            max={param.max}
            step={param.increment}
            value={form.params[param.key] ?? ''}
            oninput={(e) => setParam(param.key, (e.target as HTMLInputElement).value)}
          />
          {#if param.unit}<span class="ui-meta w-6">{param.unit}</span>{/if}
        {/if}
      </div>
    {/snippet}
    {#each (kind.params ?? []).filter(p => kind.engine !== 'trajectory-analysis' && !p.advanced && visibleParam(p) && !(distance && DISTANCE_OWNED_PARAMS.has(p.key))) as param}
      {@render parameter(param)}
    {/each}
    {#if kind.engine === 'site-analysis' && (kind.params ?? []).some(p => p.advanced)}
      <details class="mb-2 ui-helper">
        <summary class="cursor-pointer">More options</summary>
        <div class="mt-2">
          {#each (kind.params ?? []).filter(p => p.advanced && visibleParam(p)) as param}
            {@render parameter(param)}
          {/each}
        </div>
      </details>
    {/if}
    {#if kind.engine === 'site-analysis'}
      <!-- One short cue for what this search measures; the details are under the kind's help. -->
      <p class="ui-meta mb-2 text-text-secondary" role="note" data-testid="site-caveat"
        title={kind.resultNotice}>{ef.kind === 'site-horizon' ? 'Geometric · reference horizon' : 'Geometric positions · no light-time correction'}</p>
    {/if}
    <!-- One window choice; only Custom exposes the editable timestamps. -->
    <div class="flex items-center gap-2 mb-1.5">
      <div class="w-20 shrink-0 flex items-center gap-1">
        <label for="event-window" class="ui-label">{kind.engine === 'trajectory-analysis' ? 'During' : 'Window'}</label>
        <Popover.Root>
          <Popover.Trigger class="text-text-muted hover:text-text-primary cursor-pointer" aria-label="How search windows are chosen">
            <CircleHelp size={12} />
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content side="bottom" align="start" sideOffset={6} class="w-64 max-w-[calc(100cqw-24px)] p-3 ui-helper">
              <p>Suggested starts near the current scene time: up to {ef.kind === 'occultation' ? '90 days' : '2 years'}, clipped to usable coverage when known.</p>
              <p class="mt-2">Available chooses one full searchable interval. Separate intervals exclude gaps in kernel coverage, with a small buffer at each edge. Custom lets you enter dates.</p>
              <p class="mt-2 font-mono">{utc(form.startEt)} – {utc(form.endEt)} UTC</p>
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      </div>
      <select
        id="event-window"
        class="ui-control min-w-0 flex-1 bg-surface-3 text-text-primary border border-border rounded px-1.5 py-1 cursor-pointer outline-none"
        value={windowSelection}
        onchange={(e) => chooseWindow((e.target as HTMLSelectElement).value)}
        title={windowSelection === 'suggested'
          ? `Suggested: centered on the current scene time, limited to ${ef.kind === 'occultation' ? '90 days' : '2 years'}, and clipped to usable coverage when known. ${utc(form.startEt)} – ${utc(form.endEt)}`
          : `${utc(form.startEt)} – ${utc(form.endEt)}`}
      >
        <option value="suggested">{windowSelection === 'suggested' ? `${kind.engine === 'trajectory-analysis' ? '' : 'Suggested · '}${compactRange(form.startEt, form.endEt)}` : 'Suggested window'}</option>
        {#each coverage?.windows ?? [] as w, index (w.start)}
          <option value={`available:${index}`}>Available · {compactRange(w.start, w.end)}{index > 0 ? ` (${formatSeconds(w.start - coverage!.windows[index - 1]!.end)} gap)` : ''}</option>
        {/each}
        {#if sourceWindow}<option value="source">Trajectory envelope (may include gaps) · {compactRange(sourceWindow.start, sourceWindow.end)}</option>{/if}
        <option value="visible">Visible timeline · {windowSelection === 'visible' ? compactRange(form.startEt, form.endEt) : compactRange(vs.scrubMin, vs.scrubMax)}</option>
        <option value="catalog">Catalog span · {windowSelection === 'catalog' ? compactRange(form.startEt, form.endEt) : compactRange(vs.scrubBaseMin, vs.scrubBaseMax)}</option>
        <option value="custom">{kind.engine === 'trajectory-analysis' && windowSelection === 'custom' ? compactRange(form.startEt, form.endEt) : 'Custom…'}</option>
      </select>
    </div>
    {#if kind.engine === 'trajectory-analysis' && form.params.scope !== 'window'}
      <p class="ui-helper mb-2 ml-22">Within {form.params.scope === 'selected-activities' ? 'selected' : 'mission'} activities{form.params.activityKind && form.params.activityKind !== 'all' ? ` · ${form.params.activityKind}` : ''} · edit in More options</p>
    {/if}
    {#if kind.engine !== 'trajectory-analysis' && sourceWindow && isCurrentWindow(sourceWindow)}
      <p class="ui-helper mb-2" role="note">Source envelope across objects and intervals; gaps and relative-state or terrain coverage are checked during search. This span is not guaranteed usable throughout.</p>
    {/if}
    {#if windowSelection === 'custom'}
      <details class="ui-helper mb-2" open={kind.engine !== 'trajectory-analysis' || editWindow}>
        <summary class="cursor-pointer">Edit dates</summary>
      <div class="flex items-center gap-2 mb-1.5">
        <label for="event-from" class="ui-label w-20 shrink-0">From</label>
        <input
          id="event-from"
          class="ui-control min-w-0 flex-1 bg-surface-3 text-text-primary border rounded px-1.5 py-1 font-mono outline-none
                 {startBad ? 'border-warning' : 'border-border'}"
          bind:value={startText}
          onblur={commitStart}
          onkeydown={(e) => { if (e.key === 'Enter') commitStart(); }}
        />
      </div>
      <div class="flex items-center gap-2 mb-1.5">
        <label for="event-to" class="ui-label w-20 shrink-0">To</label>
        <input
          id="event-to"
          class="ui-control min-w-0 flex-1 bg-surface-3 text-text-primary border rounded px-1.5 py-1 font-mono outline-none
                 {endBad ? 'border-warning' : 'border-border'}"
          bind:value={endText}
          onblur={commitEnd}
          onkeydown={(e) => { if (e.key === 'Enter') commitEnd(); }}
        />
      </div>
      </details>
    {/if}
    {#if coverage?.status === 'available' && outside.length > 0 && (coverage.exact || unavailable)}
      <p class="event-range invalid mb-2 ml-22" role="status">
        <span class="event-range-heading">Outside available range.</span>
        Choose an available window above.
      </p>
    {:else if coverage && coverage.status === 'none'}
      <div class="event-range invalid mb-2 ml-22" role="status">
        <p class="event-range-heading">No usable range for {coverageSubject}</p>
        {#if coverage.problems.length === 1}
          <p class="event-range-reason">{coverage.problems[0]}</p>
        {:else if coverage.problems.length > 1}
          <details class="event-range-reason">
            <summary>{coverage.problems.length} missing requirements</summary>
            <ul class="list-disc pl-4">
              {#each coverage.problems as problem}<li>{problem}</li>{/each}
            </ul>
          </details>
        {/if}
      </div>
    {/if}
    {#if coverage?.status === 'available' && !coverage.exact && coverage.caveats.length}
      <details class="event-range-details mb-2 ml-22">
        <summary>Available range is approximate</summary>
        <ul class="list-disc pl-4">
          {#each coverage.caveats as caveat}<li>{caveat}</li>{/each}
        </ul>
      </details>
    {/if}

    {#if kind.engine === 'trajectory-analysis'}
      <details class="mb-2 ui-helper" bind:open={advancedOpen}>
        <summary class="cursor-pointer">More options</summary>
        <div class="mt-2">
    {#if kind.engine === 'trajectory-analysis' && form.params.scope !== 'window' && availableActivities.length === 0}
      <p class="ui-helper mb-2" role="status">No explicit mission activities match. Choose another kind, vehicle or time window. Activities are not inferred from trajectory arcs.</p>
    {/if}

          {#each (kind.params ?? []).filter(p => !['metric', 'extremum', ...HEIGHT_KEYS].includes(p.key) && visibleParam(p)) as param}
            {@render parameter(param)}
          {/each}
    <div class="flex items-center gap-2 mb-2">
      <span class="ui-label w-20 shrink-0">{form.params.sampling === 'fixed' ? 'Max step' : 'Min step'}</span>
      <select
        class="ui-control min-w-0 flex-1 bg-surface-3 text-text-primary border border-border rounded px-1.5 py-1 cursor-pointer outline-none"
        value={String(form.step)}
        onchange={(e) => setStep(Number((e.target as HTMLSelectElement).value))}
        title="Adaptive uses this as a minimum spacing and reports actual spacing; Fixed uses it as a maximum. Source breakpoints are retained. Narrow unsampled extrema may be missed."
      >
        {#each STEP_PRESETS as preset}
          <option value={String(preset.seconds)}>{preset.label}</option>
        {/each}
        {#if !STEP_PRESETS.some((p) => p.seconds === form.step)}
          <option value={String(form.step)}>{formatSeconds(form.step)}</option>
        {/if}
      </select>
    </div>

        </div>
      </details>
    {:else}
    <div class="flex items-center gap-2 mb-2">
      <span class="ui-label w-20 shrink-0">Step</span>
      <select
        class="ui-control min-w-0 flex-1 bg-surface-3 text-text-primary border border-border rounded px-1.5 py-1 cursor-pointer outline-none"
        value={String(form.step)}
        onchange={(e) => setStep(Number((e.target as HTMLSelectElement).value))}
        title="Sampling interval. An event shorter than the step can be missed."
      >
        {#each STEP_PRESETS as preset}
          <option value={String(preset.seconds)}>{preset.label}</option>
        {/each}
        {#if fittingStep && !STEP_PRESETS.some((p) => p.seconds === fittingStep) && fittingStep !== form.step}
          <option value={String(fittingStep)}>{formatSeconds(fittingStep)} (fits the limit)</option>
        {/if}
        {#if !STEP_PRESETS.some((p) => p.seconds === form.step)}
          <option value={String(form.step)}>{formatSeconds(form.step)}</option>
        {/if}
      </select>
    </div>
    {#if kind.engine === 'site-analysis' && form.endEt > form.startEt && form.step > 0}
      <p class="ui-meta -mt-1 mb-2 text-text-secondary flex items-center gap-2" data-testid="event-sample-estimate">
        <span>About {estimateSurveySamples({ start: form.startEt, end: form.endEt }, form.step).toLocaleString('en-US')} samples{fittingStep ? ', over the limit' : ''}</span>
        {#if fittingStep}
          <button type="button" class="ui-meta underline cursor-pointer text-text-primary" data-testid="event-use-fitting-step" onclick={() => setStep(fittingStep!)}>Use {formatSeconds(fittingStep)}</button>
        {/if}
      </p>
    {/if}

    {/if}

    {#if metricUnavailable}
      <p class="event-metric-unavailable ui-helper mb-2" role="note">{metricUnavailable}</p>
    {/if}

    <!-- Run. A long search is survivable now that it runs off the main thread,
         so it is also worth being able to give up on. -->
    <div class="flex items-center gap-1.5">
      <button
        class="ui-control flex-1 flex items-center justify-center gap-1.5 rounded border border-border bg-surface-3 px-2 py-1.5 text-text-primary
               hover:border-accent disabled:opacity-40 disabled:hover:border-border transition-colors cursor-pointer"
        disabled={!canSearch}
        onclick={runSearch}
      >
        {#if ef.running}
          <!-- Keep the percentage hidden: equal call slices describe search
               progress, but do not measure each call's relative cost. -->
          <Loader2 size={12} class="animate-spin" /> Searching…
        {:else}
          <Search size={12} /> {kind.engine === 'trajectory-analysis' ? findButtonLabels[heightFind] ?? 'Find' : 'Find events'}
        {/if}
      </button>
      {#if ef.running}
        <button
          class="ui-control flex items-center justify-center gap-1.5 rounded border border-border bg-surface-3 px-2 py-1.5 text-text-secondary
                 hover:border-accent hover:text-text-primary transition-colors cursor-pointer"
          onclick={cancelSearch}
          title="Stop this search"
        >
          <Ban size={12} /> Cancel
        </button>
      {/if}
    </div>

    <!-- CSPICE reports each call's progress; EventSearch maps planned calls
         into slices of this bar. Refinement and diagnostic calls have no known
         cost, so no numerical percentage is shown. Providers without a reporter
         retain the spinner. -->
    {#if ef.running && ef.progress}
      <div
        class="mt-1.5 h-1 w-full overflow-hidden rounded bg-surface-3"
        role="progressbar"
        aria-label="Event search progress"
        title="Search progress across planned geometry calls. Calls may take different amounts of time."
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(ef.progress.fraction * 100)}
      >
        <div
          class="h-full bg-accent transition-[width] duration-200"
          style={`width: ${Math.round(ef.progress.fraction * 100)}%`}
        ></div>
      </div>
    {/if}

    {#if ef.restoring}<p class="ui-helper mt-1.5" role="status">Restoring shared event searches…</p>{/if}

    {#if unfilledRoles.length > 0}
      <div class="ui-label mt-1.5">
        Choose a body for {kind.roles.filter((r) => unfilledRoles.includes(r.role)).map((r) => r.label.toLowerCase()).join(' and ')}.
      </div>
    {/if}
  {/if}

  <details class="ui-helper mt-2 event-search-management">
    <summary class="cursor-pointer">Manage searches{configuredQueries.length ? ` (${configuredQueries.length})` : ''}</summary>
    {#if configured}
      <div class="mt-1.5 flex items-center gap-3 ui-helper">
        <label class="flex items-center gap-1 cursor-pointer" title="Include this search in analysis">
          <input
            type="checkbox"
            class="accent-accent"
            checked={configured.enabled}
            onchange={(e) => setConfiguredQueryEnabled(configured.id, (e.target as HTMLInputElement).checked)}
          />
          Enabled
        </label>
        <label class="flex items-center gap-1 cursor-pointer" title="Show this search on the timeline">
          <input
            type="checkbox"
            class="accent-accent"
            checked={configured.visible}
            onchange={(e) => setCurrentQueryVisible((e.target as HTMLInputElement).checked)}
          />
          Timeline
        </label>
      </div>
    {/if}

  <!-- The list, once there is more than the one being edited: two or more
       searches, or one while the form holds an unsaved draft. -->
  {#if configuredQueries.length > 1 || (configuredQueries.length === 1 && configuredQueries[0].id !== ef.configuredId)}
    <div class="mt-2 pt-2 border-t border-border">
      <div class="flex items-center justify-between gap-2 mb-1">
        <span class="ui-section-label">Searches</span>
      </div>
      <div class="flex flex-col gap-0.5">
        {#each configuredQueries as query, qi (query.id)}
          <div class="configured-query flex items-center gap-1 rounded px-1.5 py-1" class:active={query.id === ef.configuredId}>
            <button class="min-w-0 flex-1 truncate text-left ui-helper" onclick={() => openConfiguredQuery(query.id)} title={query.label}>
              {query.label}
            </button>
            <label title="Enabled in analysis" class="ui-meta flex items-center gap-0.5 cursor-pointer">
              <input type="checkbox" checked={query.enabled} onchange={(e) => setConfiguredQueryEnabled(query.id, (e.target as HTMLInputElement).checked)} /> on
            </label>
            <label title="Visible on timeline" class="ui-meta flex items-center gap-0.5 cursor-pointer">
              <input type="checkbox" checked={query.visible} onchange={(e) => setConfiguredQueryVisible(query.id, (e.target as HTMLInputElement).checked)} /> time
            </label>
            <span class="query-move" role="group" aria-label="Move search">
              <button
                class="query-action"
                onclick={() => moveEventQuery(query.id, -1)}
                disabled={qi === 0}
                aria-label="Move {query.label} up"
                title="Move up"
              ><ArrowUp size={11} /></button>
              <button
                class="query-action"
                onclick={() => moveEventQuery(query.id, 1)}
                disabled={qi === configuredQueries.length - 1}
                aria-label="Move {query.label} down"
                title="Move down"
              ><ArrowDown size={11} /></button>
            </span>
            <button
              class="query-action remove-query"
              onclick={() => removeConfiguredQuery(query.id)}
              aria-label="Remove {query.label}"
              title="Remove search"
            ><Trash2 size={11} /></button>
          </div>
        {/each}
      </div>
    </div>
  {/if}
  </details>
  <div class="mt-2 flex justify-end">
    <button class="ctrl-link flex items-center gap-0.5" onclick={createNewSearch}>
      <Plus size={10} /> New search
    </button>
  </div>

  <!-- Results -->
  {#if ef.fault && !(unavailable && ef.fault.code === 'unavailable')}
    <!-- A fault is "we could not look", which reads differently from a search
         that ran and matched nothing. -->
    <div class="ui-label mt-2 pt-2 border-t border-border text-warning">
      {#if ef.fault.code === 'provider-error' && coverage?.status === 'available' && outside.length > 0}
        <!-- Say what to do about it first; SPICE's own words stay one click away. -->
        <p>
          The search window reaches outside the range the loaded kernels support for {coverageSubject}.
          Pick one of the available ranges above.
        </p>
        <details class="mt-1 text-text-secondary">
          <summary class="cursor-pointer">SPICE error</summary>
          <p class="mt-0.5 font-mono break-words">{ef.fault.message}</p>
        </details>
      {:else if ef.fault.code === 'provider-error' && coverage?.status === 'none'}
        <p>The loaded kernels cannot compute this geometry; see the missing data above.</p>
        <details class="mt-1 text-text-secondary">
          <summary class="cursor-pointer">SPICE error</summary>
          <p class="mt-0.5 font-mono break-words">{ef.fault.message}</p>
        </details>
      {:else}
        {faultMessage(ef.fault)}
      {/if}
    </div>
  {:else if ef.searched && ef.events.length === 0}
    <div class="ui-label mt-2 pt-2 border-t border-border">
      {#if kind.engine === 'trajectory-analysis' && multiEvent}
        <p>{heightFind === 'above' || heightFind === 'below' ? `Never ${heightFind} ${formatKm(Number(form?.params.thresholdKm))}` : `No local ${heightFind === 'local-minimum' ? 'valleys' : 'peaks'}`} in the searched time.</p>
        {#if heightSearchFaults.length}<p class="height-caution mt-1" role="status">{heightSearchFaults.length} searched interval{heightSearchFaults.length === 1 ? '' : 's'} had data gaps, unknown source coverage or reached the work limit, so events there could be missing.</p>{/if}
      {:else if kind.engine !== 'trajectory-analysis' && searchedGaps && !searchedGaps.complete}
        <!-- Nothing matched where the window could be searched; the rest could not be. -->
        <p>No matching events where the window could be searched.</p>
        <details class="ui-helper mt-1 searched-incomplete" role="status">
          <summary class="cursor-pointer">Incomplete: {searchedGaps.gaps.length === 1 ? 'one stretch' : `${searchedGaps.gaps.length} stretches`} of the window not searched</summary>
          {#each searchedGaps.gaps as gap}
            <p class="mt-1">{gap.window ? `${compactRange(gap.window.start, gap.window.end)} UTC: ${gapReason(gap.message)}` : gap.message}</p>
          {/each}
        </details>
      {:else}
        <p>No matching events in this window.</p>
      {/if}
      {#if ef.hint}
        <!-- The kind turning "nothing matched" into an actual measurement. -->
        <p class="mt-1 text-text-secondary">{ef.hint}</p>
      {/if}
      <p class="mt-1">Try a wider window, a looser condition, or a shorter step.</p>
    </div>
  {:else if ef.events.length > 0}
    <div class="mt-2 pt-2 border-t border-border">
      {#if kind.engine !== 'trajectory-analysis' && searchedGaps && !searchedGaps.complete}
        <details class="ui-helper mb-2 searched-incomplete" role="status">
          <summary class="cursor-pointer">Incomplete: {searchedGaps.gaps.length === 1 ? 'one stretch' : `${searchedGaps.gaps.length} stretches`} of the window not searched</summary>
          {#each searchedGaps.gaps as gap}
            <p class="mt-1">{gap.window ? `${compactRange(gap.window.start, gap.window.end)} UTC: ${gapReason(gap.message)}` : gap.message}</p>
          {/each}
        </details>
      {/if}
      {#if kind.engine !== 'trajectory-analysis' && ef.hint}<p class="ui-helper mb-2" role="status">{ef.hint}</p>{/if}
      <div class="flex items-center justify-between gap-2 mb-1">
        <span class="ui-section-label">
          {kind.engine !== 'trajectory-analysis' ? `${ef.events.length} event${ef.events.length === 1 ? '' : 's'}`
            : spanResults ? [ef.events.filter(e => e.trajectoryInterval?.kind === 'interval').length, ef.events.filter(e => e.trajectoryInterval?.kind === 'touch').length].map((n, i) => n || !i ? `${n} ${i ? 'touch' : 'span'}${n === 1 ? '' : i ? 'es' : 's'}` : '').filter(Boolean).join(' · ')
              : ef.events.some(e => e.trajectoryAnalysis?.candidate === 'local') ? `${ef.events.length} local ${ef.events[0]?.trajectoryAnalysis?.extremum === 'minimum' ? 'valley' : 'peak'}${ef.events.length === 1 ? '' : 's'}`
                : ef.events.length === 1 ? 'Result' : `${ef.events.length} candidates`}
        </span>
        {#if metricSortLabel && ef.events.length > 1}
          <!-- One labelled control: what the list is ordered by. -->
          <div class="sort-control ui-meta" role="group" aria-label="Sort results">
            <span>Sort:</span>
            <button class="ctrl-link" class:on={ef.sort === 'time'} aria-pressed={ef.sort === 'time'} onclick={() => setSort('time')}>Time</button>
            <span aria-hidden="true">|</span>
            <button
              class="ctrl-link"
              class:on={ef.sort === 'metric'}
              aria-pressed={ef.sort === 'metric'}
              onclick={() => setSort('metric')}
              title={(ef.events[0]?.trajectoryAnalysis?.extremum ?? ef.events[0]?.trajectoryInterval?.extreme?.kind) === 'maximum' ? 'Highest first' : 'Lowest first'}
            >{metricSortLabel}</button>
          </div>
        {/if}
      </div>
      {#if mixedTemporality}
      <div class="event-marker-legend ui-helper" aria-label="3D event marker legend">
        <span><i class="event-marker-diamond" aria-hidden="true"></i>Instant</span>
        <span><i class="event-marker-span" aria-hidden="true"></i>Interval</span>
      </div>
      {/if}
      <div bind:this={resultsListEl} class="event-results flex flex-col gap-1" tabindex="-1">
        {#if virtual && listWindow.top > 0}<div aria-hidden="true" style:height={`${listWindow.top - ROW_GAP}px`}></div>{/if}
        {#each windowedEvents as event (rowKey(event))}
          {@const headline = headlineMetric(event)}
          {@const atPlayhead = eventContainsTime(event, vs.et)}
          {@const measured = event.trajectoryAnalysis ?? event.trajectoryInterval}
          {@const seekable = !!headline && !measured && !!metricSeekTitle(headline)}
          <!-- The card holds sibling controls, never nested ones: the button
               selects the result, the extremum readout seeks to its own
               epoch, and the selected result's details follow both. -->
          <div
            use:measureRow={rowKey(event)}
            data-row-key={rowKey(event)}
            class="result-wrap analysis-row rounded border"
            role="group"
            aria-label={event.label}
            class:measurement-card={!!measured}
            class:selected={isSelectedEvent(event)}
            class:preview={ef.previewId === event.id && ef.previewQueryId === event.queryId}
            class:at-playhead={atPlayhead}
            onpointerenter={() => previewEvent(event)}
            onpointerleave={() => previewEvent(null)}
          >
          <div class="event-row">
          <button
            class="event-result text-left rounded px-2 py-2 cursor-pointer"
            class:selected={isSelectedEvent(event)}
            tabindex={rowKey(event) === tabStop ? 0 : -1}
            onclick={() => selectEvent(event)}
            onfocus={() => { focusKey = rowKey(event); previewEvent(event); }}
            onblur={() => previewEvent(null)}
            title={event.label}
          >
            {#if event.trajectoryAnalysis}
              {@const result = event.trajectoryAnalysis}
              <div class="height-answer"><strong>{headline ? formatMetric(headline) : ''}</strong> {heightReference(result)}</div>
              <p class="height-context">{result.object}{result.activityName ? ` · ${result.activityName}` : ''} · {eventTime(event)} UTC</p>
              <span class="height-go">Go to result →</span>
            {/if}
            {#if event.trajectoryInterval}
              {@const span = event.trajectoryInterval}
              <!-- Who and when lead; then the span's own extreme and duration. -->
              <p class="height-identity">{span.object}{span.activityName ? ` · ${span.activityName}` : ''}</p>
              {#if span.kind === 'touch'}
                <div class="height-answer"><strong>Reaches {formatKm(span.thresholdKm)}</strong> {heightReference(span)}</div>
                <p class="height-context">{eventTime(event)} UTC · exact touch, not a span</p>
              {:else}
                <p class="height-context">{compactRange(span.start, span.end)} UTC</p>
                <div class="height-answer"><strong>{headline ? formatMetric(headline) : '—'}</strong> {spanExtremeLabel(span).toLowerCase()} · {formatSeconds(span.durationSeconds)}</div>
                {#if span.coverage === 'partial'}<p class="height-partial">{spanPartial(span)}</p>{/if}
              {/if}
            {/if}
            {#if !measured}
            <div class="flex justify-between gap-2 items-baseline">
              <span class="ui-readout event-time">{eventTime(event)}</span>
              <!-- A bare "2.5 d" beside a date reads as an offset from it.
                   Say which quantity it is. -->
              <span class="flex items-center gap-1.5">
                {#if atPlayhead}<span class="ui-meta event-now">at playhead</span>{/if}
                {#if isIntervalEvent(event)}
                  <span class="ui-meta" title="How long this event lasted, start to end">
                    lasts {formatSeconds(eventDuration(event))}
                  </span>
                {:else if mixedTemporality}
                  <!-- Only worth saying when the list mixes instants and
                       spans; otherwise the legend already says it. -->
                  <span class="ui-meta" title="This event is a single instant, not a span">instant</span>
                {/if}
              </span>
            </div>
            {#if headline && seekable}
              <!-- The value's place, kept so the line lays out as before; the
                   seek control is drawn over it, outside this button. -->
              <div class="event-summary">
                <span>{headline.label}</span>
                <span class="ui-readout event-value value-slot" aria-hidden="true">{formatMetric(headline)}</span>
              </div>
            {:else if headline}
              <div class="event-summary">
                <span>{headline.label}</span>
                <span class="ui-readout event-value">{formatMetric(headline)}</span>
              </div>
            {:else}
              <div class="event-summary">{eventSummary(event)}</div>
            {/if}
            {/if}
          </button>
          {#if headline && seekable}
            <div class="event-summary value-overlay" class:selected={isSelectedEvent(event)}>
              <span class="value-slot" aria-hidden="true">{headline.label}</span>
              <EventMetricValue {event} metric={headline} class="ui-readout event-value" />
            </div>
          {/if}
          </div>
          {#if isSelectedEvent(event) && !measured}
            <div class="event-selected-details -mt-1 px-2 pb-2"><EventDetails {event} legend /></div>
          {/if}
          {#if measured}
            <details class="measurement-details ui-helper px-2 pb-2" open={openDetails.has(rowKey(event))} ontoggle={(e) => toggleDetails(rowKey(event), (e.currentTarget as HTMLDetailsElement).open)}><summary class="cursor-pointer">{event.trajectoryInterval ? 'How this was found' : 'Measurement details'}</summary>{#if openDetails.has(rowKey(event))}<EventDetails {event} />{/if}</details>
          {/if}
          {#if isSelectedEvent(event)}
            <!-- Deselect without re-seeking; clicking the row itself still
                 re-focuses the event. -->
            <button class="clear-selected" onclick={clearSelection} aria-label="Clear selection" title="Clear selection (Esc)">
              <X size={12} />
            </button>
          {/if}
          </div>
        {/each}
        {#if virtual && listWindow.bottom > 0}<div aria-hidden="true" style:height={`${listWindow.bottom - ROW_GAP}px`}></div>{/if}
      </div>
      {#if kind.engine === 'trajectory-analysis'}
        {#if sourceEdgeSpans}<p class="height-caution ui-helper mt-2" role="status">{sourceEdgeSpans} span{sourceEdgeSpans === 1 ? '' : 's'} start{sourceEdgeSpans === 1 ? 's' : ''} or end{sourceEdgeSpans === 1 ? 's' : ''} where the source's data coverage starts or stops, not at a height crossing. The source gives no position outside its coverage, so the height there is not established and no span is joined across it. A pose the viewer holds there is a display hold, not data.</p>{/if}
        {#if unevaluatedEdgeSpans}<p class="height-caution ui-helper mt-2" role="status">{unevaluatedEdgeSpans} span{unevaluatedEdgeSpans === 1 ? '' : 's'} start{unevaluatedEdgeSpans === 1 ? 's' : ''} or end{unevaluatedEdgeSpans === 1 ? 's' : ''} where the height could not be evaluated (a position, frame or terrain sample is unavailable there), not at a height crossing. No span is joined across those stretches.</p>{/if}
        {#if multiEvent && heightSearchFaults.length}<p class="height-caution ui-helper mt-2" role="status">{heightSearchFaults.length} searched interval{heightSearchFaults.length === 1 ? '' : 's'} had data gaps, unknown source coverage or reached the work limit, so more events could be missing there{spanResults ? ', and partial spans end at the last epoch verified' : ''}.</p>
        {:else if incomplete && spanResults}<p class="height-caution ui-helper mt-2" role="status">Partial spans were last verified where they stop; no span is bridged across a gap.</p>
        {:else if incomplete && multiEvent}<p class="height-caution ui-helper mt-2" role="status">Some peaks or valleys come from intervals with gaps or limits; they are sampled candidates there.</p>
        {:else if incomplete}<p class="height-caution ui-helper mt-2" role="status">Numerically or temporally limited search — {ef.events[0]?.trajectoryAnalysis?.extremum === 'minimum' ? 'lowest' : 'highest'} measured candidate, not a confirmed {ef.events[0]?.trajectoryAnalysis?.extremum === 'minimum' ? 'minimum' : 'maximum'}.</p>{/if}
        <details class="ui-helper mt-1 event-coverage-details">
          <summary class="cursor-pointer">Coverage details</summary>
          {#if spanResults}
          <p class="mt-1">{ef.events.filter(e => e.trajectoryInterval?.kind === 'interval').length} spans and {ef.events.filter(e => e.trajectoryInterval?.kind === 'touch').length} exact touches; {ef.events.filter(e => e.trajectoryInterval?.coverage === 'partial').length} partial. Endpoints are the last verified epochs: crossings are bisected to the refinement tolerance, and a span that reaches the search edge is cut there, not refined. Source accuracy and global height error remain uncertified.</p>
          {:else}
          <p class="mt-1">{ef.events.length} intervals produced candidates; {ef.events.filter(e=>e.trajectoryAnalysis?.completeness?.temporal==='complete').length} have complete temporal coverage at source epoch encoding precision; {ef.events.filter(e=>e.trajectoryAnalysis?.completeness?.numerical==='budget-limited').length} reached local numerical limits. Source accuracy and global height error remain uncertified.</p>
          {/if}
          <p class="mt-1">{ef.hint ?? (multiEvent ? 'Every sampled and locally refined peak, valley or span per object and matching interval; not certified, and no overall winner.' : 'One sampled and locally refined candidate per object and matching interval; not certified global extrema.')}</p>
          <!-- One line per limited searched interval, however many results it produced. -->
          {#each partialScopes.slice(0, 8) as scope}
            <p class="mt-1">Limited interval: {scope.object} · {compactRange(scope.start, scope.end)} UTC. Trajectory: {scope.source}{scope.terrain ? `; terrain: ${scope.terrain}` : ''}.</p>
          {/each}
          {#if partialScopes.length > 8}<p class="mt-1">…and {partialScopes.length - 8} more limited intervals.</p>{/if}
          {#if incomplete}<p class="mt-1">Temporal gaps, unavailable samples and numerical limits are separate. A numerically limited interval could contain a higher value. Missing terrain never falls back to a reference surface.</p>{/if}
        </details>
      {/if}
    </div>
  {/if}
</InstrumentPanel>

<style>
  .height-answer { font-size: var(--text-body); color: var(--color-text-primary); line-height: 1.4; }
  .height-answer strong { font-size: 1.25em; font-weight: 650; }
  .height-context { color: var(--color-text-secondary); font-size: var(--text-label); margin-top: 3px; line-height: 1.5; }
  .height-go { display: inline-block; color: var(--color-primary-accent); font-size: var(--text-label); margin-top: 4px; }
  .height-identity { color: var(--color-text-primary); font-size: var(--text-label); font-weight: 600; margin-bottom: 2px; }
  .height-partial { color: var(--color-warning); font-size: var(--text-label); margin-top: 3px; }
  .height-caution { color: var(--color-text-secondary); border-left: 2px solid var(--color-warning); padding-left: 7px; }
  .event-search-management { color: var(--color-text-secondary); }
  /* Inline text controls. */
  .ctrl-link {
    font-size: 10px;
    color: var(--color-text-muted);
    background: none;
    border: none;
    cursor: pointer;
    padding: 0;
    transition: color 0.1s;
  }
  .ctrl-link:hover {
    color: var(--color-text-primary);
  }

  .configured-query {
    border: 1px solid transparent;
  }
  /* Reorder and remove: quiet until the row is hovered or focused; remove
     turns red only on its own hover. */
  .query-move {
    display: flex;
  }
  .query-action {
    display: flex;
    padding: 2px;
    border: none;
    border-radius: 3px;
    background: none;
    color: var(--color-text-muted);
    cursor: pointer;
    opacity: 0;
  }
  .configured-query:hover .query-action,
  .configured-query:focus-within .query-action {
    opacity: 1;
  }
  .configured-query .query-action:disabled {
    opacity: 0.25;
    cursor: default;
  }
  .configured-query:not(:hover):not(:focus-within) .query-action:disabled {
    opacity: 0;
  }
  .query-action:hover:not(:disabled) {
    color: var(--color-text-primary);
    background: var(--color-control-hover);
  }
  .remove-query:hover {
    color: var(--color-error);
  }
  .result-wrap {
    position: relative;
    border-color: transparent;
    background: transparent;
    transition:
      border-color var(--duration-chrome) var(--ease-chrome),
      background var(--duration-chrome) var(--ease-chrome);
  }
  /* The selection button and the extremum readout share one grid cell's
     bottom line: the button spans the card, and the readout row, laid out
     exactly as the button's own last line (whose value it hides), sits over
     it. Only the readout itself takes the pointer. */
  .event-row {
    display: grid;
    grid-template-columns: 100%;
    grid-template-rows: auto auto;
  }
  .event-row > .event-result {
    grid-column: 1;
    grid-row: 1 / 3;
  }
  .value-overlay {
    grid-column: 1;
    grid-row: 2;
    align-self: end;
    z-index: 1;
    padding: 0 0.5rem 0.5rem;
    pointer-events: none;
  }
  .value-overlay.selected {
    padding-right: 30px;
  }
  .value-overlay :global(.event-value) {
    pointer-events: auto;
  }
  .value-slot {
    visibility: hidden;
  }
  /* The card fills its row, so the selected card's × sits in the card's own
     corner rather than out in the panel's whitespace. */
  .event-result {
    --row-accent: var(--color-primary-accent);
    display: block;
    width: 100%;
  }
  .sort-control {
    display: flex;
    align-items: baseline;
    gap: 4px;
  }
  .sort-control .ctrl-link.on {
    color: var(--color-text-primary);
  }
  .measurement-card {
    --row-accent: var(--color-primary-accent);
    border: 1px solid transparent;
    border-radius: 4px;
  }
  .result-wrap .event-result.selected {
    padding-right: 30px;
  }
  .clear-selected {
    position: absolute;
    top: 4px;
    right: 4px;
    display: flex;
    padding: 3px;
    border: none;
    border-radius: 3px;
    background: var(--color-surface-3);
    color: var(--color-text-secondary);
    cursor: pointer;
  }
  .clear-selected:hover {
    color: var(--color-text-primary);
    background: var(--color-control-hover);
  }
  .configured-query.active {
    border-color: var(--color-border-strong);
    background: var(--color-chrome-active-bg);
  }

  .event-result {
    border: none;
    background: transparent;
  }
  .result-wrap.preview:not(.selected) {
    border-color: color-mix(in srgb, var(--color-primary-accent) 45%, transparent);
    background: color-mix(in srgb, var(--color-primary-accent) 7%, transparent);
  }
  .result-wrap.at-playhead:not(.selected) {
    box-shadow: inset 1px 0 0 color-mix(in srgb, var(--color-event-accent) 60%, transparent);
  }
  .event-now {
    color: var(--color-event-accent);
  }
  .event-summary {
    margin-top: 1px;
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--space-ui-3);
    font-family: var(--font-sans);
    font-size: var(--text-label);
    color: var(--color-text-secondary);
  }
  .event-time {
    font-weight: 590;
  }
  /* Rendered by EventMetricValue, so reached through the row. */
  .event-summary :global(.event-value) {
    font-weight: 500;
    color: var(--color-text-secondary);
  }
  .event-unavailable {
    padding: 5px 7px;
    border-left: 2px solid var(--color-warning);
    border-radius: 3px;
    background: color-mix(in srgb, var(--color-surface-3) 58%, transparent);
    color: var(--color-text-secondary);
  }
  .event-range {
    color: var(--color-text-secondary);
    font-size: var(--text-helper);
  }
  .event-range-heading {
    color: var(--color-text-secondary);
  }
  .event-range.invalid .event-range-heading {
    color: var(--color-warning);
  }
  .event-range-reason {
    margin-top: 2px;
    color: var(--color-text-secondary);
  }
  .event-range-details {
    margin-top: 3px;
    color: var(--color-text-muted);
  }
  .event-range-details summary {
    cursor: pointer;
  }
  .event-marker-legend {
    display: flex;
    flex-wrap: wrap;
    gap: 3px 10px;
    margin: 2px 0 6px;
    color: var(--color-text-secondary);
  }
  .event-marker-legend span {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
  }
  .event-marker-diamond,
  .event-marker-span {
    display: inline-block;
    flex: none;
    width: 12px;
    height: 12px;
    position: relative;
    color: #70b7d7;
  }
  .event-marker-diamond::after {
    content: '';
    position: absolute;
    width: 7px;
    height: 7px;
    border: 1px solid currentColor;
    transform: rotate(45deg);
    top: 2px;
    left: 2px;
  }
  .event-marker-span::before {
    content: '';
    position: absolute;
    top: 5px;
    left: 1px;
    width: 10px;
    border-top: 1px solid currentColor;
  }
  .event-marker-span::after {
    content: '';
    position: absolute;
    top: 2px;
    left: 1px;
    width: 10px;
    height: 7px;
    border-left: 1px solid currentColor;
    border-right: 1px solid currentColor;
  }
  :global(.event-kind-option:is(:focus, [data-highlighted])) {
    background: var(--color-control-hover);
    color: var(--color-text-primary);
  }
  :global(.event-kind-option:is(:focus, [data-highlighted]) .event-kind-label) {
    color: var(--color-text-primary);
  }
  :global(.event-kind-option:is(:focus, [data-highlighted]) .event-kind-description) {
    color: var(--color-text-secondary);
  }
</style>
