<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { ImageryCompatibilityError } from '@cosmolabe/control';
  import type { ImageryBounds, ImageryDiscovery, ImageryDiscoveryPage, ImageryProduct, ImagerySelection, PlanetaryWmtsRegistration, ImageryWmtsGrid } from '@cosmolabe/control';
  import { Button } from '$lib/components/ui/button/index.js';
  import { classifyImageryCoverage } from '@cosmolabe/three';
  import * as Select from '$lib/components/ui/select/index.js';
  import * as Popover from '$lib/components/ui/popover/index.js';
  import ImagerySourceDetails, { formatBounds } from './ImagerySourceDetails.svelte';
  import { ChevronLeft, ChevronRight, Crosshair, Info, Minus, Plus, RefreshCw } from 'lucide-svelte';
  import { addImagery, discoverImagery, imageryViewFilter, listImageryProviders, removeImagery } from '../lib/appearance-control';
  import { imageryRegions } from '../lib/geographic-layers.svelte';
  import { flyToRegion, getRenderer, onViewerEvent, sceneId } from '../lib/viewer-state.svelte';

  let { body, frame, active, onback }: { body: string; frame: string; active: boolean; onback: () => void } = $props();
  const providers = $derived((void active, listImageryProviders(body)));
  let kind = $state(untrack(() => providers[0]?.id ?? 'wmts'));
  let url = $state('');
  let search = $state('');
  let rows = $state.raw<ImageryProduct[]>([]);
  let offset = $state(0);
  let pending = $state(false);
  let details = $state(false);
  let hovered = $state('');
  let focused = $state('');
  let showIncompatible = $state(false);
  let coverageFilter = $state('all');
  let categoryFilter = $state('all');
  let spatialScope = $state('all');
  let regionId = $state('');
  const regions = $derived(imageryRegions(body));
  let regionBounds = $state<ImageryBounds | null>(null);
  let viewFilter = $state.raw<ReturnType<typeof imageryViewFilter>>(null);
  let inView = $state.raw(new Set<string>());
  const bodyInView = $derived(!!viewFilter);
  let snapshot = $state<ImageryDiscoveryPage['catalog']>();
  const PAGE_SIZE = 40;
  const MAX_SEARCH_PAGES = 128;
  const MAX_AUTOMATIC_CHECKS = 16;
  let cached: { key: string; products: Map<string, ImageryProduct>; cursor: number | null; catalog?: ImageryDiscoveryPage['catalog']; pages: number } | undefined;
  let incomplete = $state(false);
  let browserRoot = $state<HTMLElement>();
  let listScroll = 0;
  let requestedProduct: string | undefined;
  let addRequest: AbortController | undefined;
  type Check = { status: 'checking' } | { status: 'checked'; product: ImageryProduct } | { status: 'failed'; message: string };
  const checks = new SvelteMap<string, Check>();
  let checksQueue: { controller: AbortController; waiting: string[]; automatic: number } | undefined;
  let checksInFlight = 0;
  let searchRequest: AbortController | undefined;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let searchDeferred = false;
  let resultsList = $state<HTMLUListElement>();
  let productId = $state('');
  let choice = $state(0);
  let policy = $state<'fixed' | 'follow-simulation' | 'latest'>('latest');
  let date = $state('');
  let projection = $state<'geographic' | 'web-mercator'>('geographic');
  let latitudeConvention = $state<'geodetic' | 'planetocentric'>('geodetic');
  let manual = $state(false);
  let radiusMeters = $state<number>();
  let scaleReferenceRadiusMeters = $state<number>();
  let matrixProjection = $state<PlanetaryWmtsRegistration['projection'] | ''>('');
  let axisOrder = $state<PlanetaryWmtsRegistration['axisOrder'] | ''>('');
  let matrixLatitude = $state<PlanetaryWmtsRegistration['latitudeConvention'] | ''>('');
  let originLongitude = $state<number>();
  let originLatitude = $state<number>();
  let standardParallel = $state<number>();
  let levels = $state(8);
  let minZoom = $state(0);
  let tileSize = $state(256);
  let west = $state<number>();
  let south = $state<number>();
  let east = $state<number>();
  let north = $state<number>();
  let registered = $state(false);
  let message = $state('');
  let announcement = $state('');
  let pendingProduct = $state('');
  let busy = $state(false);
  let searched = $state(false);
  $effect(() => {
    if (!active) return;
    untrack(() => {
      startChecks();
      if (searchDeferred || (!searched && kind !== 'wmts' && !custom) || (cached?.cursor != null && !incomplete)) void find(false);
      else if (productId && selected?.requiresInspection && !checks.has(productId)) queueCheck(productId, true);
    });
    return () => {
      stopSearch();
      stopChecks();
      addRequest?.abort();
    };
  });

  let custom = $derived(kind === 'xyz' || kind === 'tms');
  let planetary = $derived(kind === 'wmts' && body.toLowerCase() !== 'earth');
  let bounds = $derived<ImageryBounds | undefined>(west !== undefined && south !== undefined && east !== undefined && north !== undefined
    ? [west, south, east, north] : undefined);
  let incompleteBounds = $derived(!bounds && [west, south, east, north].some(value => value !== undefined));
  let selected = $derived(productWithCheck(rows.find(p => p.id === productId)));
  let selectedCheck = $derived(checks.get(productId));
  let needsInspection = $derived(!!selected?.requiresInspection);
  let availableGrids = $derived(selected?.wmtsGrids?.filter(grid => !grid.unavailable && grid.formats.length) ?? []);
  let gridIndex = $state(0);
  let grid = $derived(availableGrids[gridIndex]);
  let format = $state('');
  let selectedChoice = $derived(selected?.choices[choice]);
  let selectedExtent = $derived(selected ? productExtent(selected, grid) : undefined);
  let advertisedCoverage = $derived(selectedExtent?.bounds);
  let sourceCoverage = $derived(classifyImageryCoverage(advertisedCoverage));
  let registrationRequired = $derived(planetary && !!grid && !grid.registration);
  let assumedFrame = $derived(planetary && !!grid?.registration && !manual && !!frame);
  let manualGrid = $derived.by((): PlanetaryWmtsRegistration | undefined => {
    if ((!manual && !registrationRequired) || !grid || !frame || !matrixProjection || !axisOrder || !matrixLatitude || radiusMeters === undefined || radiusMeters <= 0) return;
    const isAngular = matrixProjection === 'geographic';
    if (!isAngular && (originLongitude === undefined || originLatitude === undefined || standardParallel === undefined)) return;
    return {
      body, frame, crs: grid.crs, matrixSet: grid.matrixSet, radiusMeters, projection: matrixProjection,
      units: isAngular ? 'degrees' : 'metres',
      axisOrder, longitudeConvention: 'east-positive-180', latitudeConvention: matrixLatitude,
      ...(isAngular && scaleReferenceRadiusMeters !== undefined ? { scaleReferenceRadiusMeters } : {}),
      ...(!isAngular ? { origin: [originLongitude!, originLatitude!] as [number, number], standardParallel: standardParallel! } : {}),
    };
  });
  let canAdd = $derived(kind === 'wmts' && planetary
    ? !!grid && !!frame && !!format && (manual || registrationRequired ? !!manualGrid : !!grid.registration)
    : !!selected && !selected.unavailable && !needsInspection);

  function productWithCheck(product?: ImageryProduct) {
    const check = product && checks.get(product.id);
    return check?.status === 'checked' ? check.product : product;
  }

  function productExtent(product: ImageryProduct, chosenGrid?: ImageryWmtsGrid) {
    const grid = chosenGrid ?? (!product.bounds ? product.wmtsGrids?.find(grid => !grid.unavailable && grid.bounds) : undefined);
    return { bounds: grid?.bounds ?? product.bounds, latitude: grid?.registration?.latitudeConvention
      ?? product.details?.latitudeConvention ?? 'geodetic' };
  }

  function coverageKind(bounds: ImageryBounds | null) {
    const coverage = classifyImageryCoverage(bounds);
    if (!coverage) return 'unknown';
    return coverage.nearGlobal ? 'global' : 'regional';
  }

  const categoryLabels = {
    optical: 'Optical', radar: 'Radar', thermal: 'Thermal', 'rendered-relief': 'Rendered relief', other: 'Other / unknown',
  };

  function resolution(product: ImageryProduct) {
    if (product.resolutionMeters) return `${Number(product.resolutionMeters.toPrecision(3))} m/px native`;
    if (!product.choices.length) return '';
    return `${Number(Math.min(...product.choices.map(choice => choice.finestGridMeters)).toPrecision(3))} m/px grid`;
  }

  function coverageLabel(bounds: ImageryBounds | null) {
    const coverage = coverageKind(bounds);
    return coverage === 'global' ? 'Global / near-global' : coverage === 'regional' ? 'Regional' : 'Coverage unknown';
  }

  function rowSummary(product: ImageryProduct) {
    return [
      resolution(product),
      coverageLabel(productExtent(product).bounds),
      product.details?.category ? categoryLabels[product.details.category] : product.details?.productType,
    ].filter(Boolean).join(' · ');
  }

  const regionLatitudePad = $derived.by(() => {
    const radii = getRenderer()?.getBodyMesh(body)?.body.radii;
    const ratio = radii ? (Math.min(...radii) / Math.max(...radii)) ** 2 : 1;
    return Math.asin((1 - ratio) / (1 + ratio)) * 180 / Math.PI;
  });

  function overlapsRegion([w, s, e, n]: ImageryBounds, latitude: ReturnType<typeof productExtent>['latitude'], [rw, rs, re, rn]: ImageryBounds) {
    // Drawn polygons use geodetic latitude. Include borderline matches when a
    // product instead advertises bounds in planetocentric latitude.
    const pad = latitude === 'planetocentric' ? regionLatitudePad : 0;
    if (n + pad < rs || s - pad > rn) return false;
    const end = e < w ? e + 360 : e;
    const regionEnd = re < rw ? re + 360 : re;
    return [-360, 0, 360].some(shift => end + shift >= rw && w + shift <= regionEnd);
  }

  const candidates = $derived(rows.flatMap(row => {
    const product = productWithCheck(row)!;
    const { bounds, latitude } = productExtent(product);
    if (coverageFilter !== 'all' && coverageKind(bounds) !== coverageFilter) return [];
    if (categoryFilter !== 'all' && (product.details?.category ?? 'other') !== categoryFilter) return [];
    return [{ product, bounds, latitude }];
  }));
  const spatialMatches = $derived(candidates.filter(({ product, bounds, latitude }) => {
    if (spatialScope === 'view') return bodyInView && (inView.has(product.id) || product.id === focused);
    if (spatialScope === 'region') return !!bounds && !!regionBounds && overlapsRegion(bounds, latitude, regionBounds);
    return true;
  }).map(({ product }) => product));
  // Keep a newly rejected row in place while the user is interacting with it.
  const matches = $derived(spatialMatches.filter(product => {
    // A planetary grid that needs manual registration is still configurable.
    return showIncompatible || (planetary && product.wmtsGrids?.some(grid => !grid.unavailable && grid.formats.length))
      || product.id === focused || product.id === hovered || !product.unavailable;
  }));
  const pageStart = $derived.by(() => {
    const start = Math.min(offset, Math.max(0, Math.floor((matches.length - 1) / PAGE_SIZE) * PAGE_SIZE));
    if (!focused) return start;
    const at = matches.findIndex(row => row.id === focused);
    return at >= 0 && (at < start || at >= start + PAGE_SIZE) ? Math.floor(at / PAGE_SIZE) * PAGE_SIZE : start;
  });
  const products = $derived(matches.slice(pageStart, pageStart + PAGE_SIZE));

  function stopSearch() {
    clearTimeout(searchTimer);
    searchRequest?.abort();
    searchRequest = undefined;
    pending = false;
  }

  function stopChecks() {
    requestedProduct = undefined;
    checksQueue?.controller.abort();
    checksQueue = undefined;
    for (const [id, check] of checks) if (check.status === 'checking') checks.delete(id);
  }

  function startChecks() {
    if (!checksQueue) checksQueue = { controller: new AbortController(), waiting: [], automatic: 0 };
  }

  function clearResults() {
    stopSearch();
    searchDeferred = false;
    stopChecks();
    startChecks();
    checks.clear();
    west = south = east = north = undefined;
    search = '';
    cached = undefined;
    snapshot = undefined;
    incomplete = false;
    rows = [];
    details = false;
    productId = hovered = focused = '';
    choice = 0;
    searched = false;
    message = '';
    registered = false;
    offset = 0;
  }

  async function find(refresh: boolean) {
    stopSearch();
    searchDeferred = false;
    const controller = new AbortController();
    searchRequest = controller;
    const source: ImageryDiscovery = kind === 'wmts' ? { kind, url: url.trim() } : { kind: 'provider', provider: kind };
    const scene = sceneId();
    const query = search;
    const key = JSON.stringify([scene, body, source, query]);
    if (refresh || cached?.key !== key) {
      stopChecks();
      startChecks();
      checks.clear();
      cached = { key, products: new Map(), cursor: 0, pages: 0 };
      rows = [];
      productId = '';
      offset = 0;
    }
    const scan = cached;
    rows = [...scan.products.values()];
    snapshot = scan.catalog;
    pending = true;
    incomplete = false;
    message = '';
    try {
      while (scan.cursor !== null && scan.pages < MAX_SEARCH_PAGES) {
        const result = await discoverImagery(body, source, {
          query, offset: scan.cursor, limit: PAGE_SIZE, refresh: refresh && scan.pages === 0, scene, signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        scan.pages++;
        scan.catalog = result.catalog ?? scan.catalog;
        snapshot = scan.catalog;
        for (const product of result.products) scan.products.set(product.id, product);
        scan.cursor = result.nextOffset;
        rows = [...scan.products.values()];
        searched = true;
        // Give the panel and input a chance to update even when every page is cached.
        if (scan.cursor !== null) await new Promise<void>(resolve => setTimeout(resolve, 0));
        if (controller.signal.aborted) return;
      }
      incomplete = scan.cursor !== null;
      if (kind === 'wmts' && !query && rows.length === 1 && !incomplete && !productId) openDetails(rows[0].id);
    } catch (error) {
      if (!controller.signal.aborted) {
        incomplete = true;
        searched = true;
        if (!selected) { details = false; productId = ''; }
        message = error instanceof Error ? error.message : String(error);
      }
    } finally {
      if (searchRequest === controller) pending = false;
    }
  }

  function changePage(start: number) {
    if (checksQueue) checksQueue.automatic = 0;
    offset = start;
    focused = hovered = '';
    resultsList?.scrollTo(0, 0);
  }

  function queueSearch() {
    stopSearch();
    searchDeferred = true;
    requestedProduct = undefined;
    details = false;
    productId = focused = hovered = '';
    rows = [];
    offset = 0;
    pending = true;
    searchTimer = setTimeout(() => void find(false), kind === 'wmts' ? 0 : 250);
  }

  function switchSource() {
    clearResults();
    if (kind !== 'wmts' && !custom) void find(false);
  }

  function navigateResults(event: KeyboardEvent) {
    if (!resultsList || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const buttons = Array.from(resultsList.querySelectorAll<HTMLButtonElement>('.product-row'));
    const current = buttons.findIndex(button => button === event.currentTarget);
    const last = buttons.length - 1;
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? last
      : Math.max(0, Math.min(last, current + (event.key === 'ArrowDown' ? 1 : -1)));
    event.preventDefault();
    buttons[index]?.focus();
  }

  function chooseGrid(index: number, grids = availableGrids) {
    gridIndex = index;
    const current = grids[index];
    format = current?.formats[0] ?? '';
    const known = current?.registration;
    radiusMeters = known?.radiusMeters;
    scaleReferenceRadiusMeters = known?.scaleReferenceRadiusMeters;
    matrixProjection = known?.projection ?? '';
    axisOrder = known?.axisOrder ?? '';
    matrixLatitude = known?.latitudeConvention ?? '';
    originLongitude = known?.origin?.[0];
    originLatitude = known?.origin?.[1];
    standardParallel = known?.standardParallel;
    manual = false;
  }

  function choose(id: string) {
    productId = id;
    choice = 0;
    message = '';
    const product = productWithCheck(rows.find(p => p.id === id));
    if (product?.requiresInspection && !checks.has(id)) queueCheck(id, true);
    const time = product?.time;
    date = time?.defaultDate ?? time?.end ?? '';
    west = south = east = north = undefined;
    if (!planetary) return;
    const grids = product?.wmtsGrids?.filter(grid => !grid.unavailable && grid.formats.length) ?? [];
    chooseGrid(Math.max(0, grids.findIndex(grid => grid.registration)), grids);
  }

  function changeSpatialScope() {
    if (spatialScope === 'view') {
      inView = new Set();
      viewFilter = imageryViewFilter(body);
    }
    if (spatialScope === 'region') {
      const extent = regions.find(region => region.id === regionId)?.extent();
      regionBounds = extent?.kind === 'box' ? [extent.west, extent.south, extent.east, extent.north]
        : extent?.pole === 'north' ? [-180, extent.boundaryLatDeg, 180, 90]
        : extent ? [-180, -90, 180, extent.boundaryLatDeg] : null;
    }
    changePage(0);
  }

  $effect(() => {
    if (!active || details || spatialScope !== 'view') return;
    const update = () => { viewFilter = imageryViewFilter(body, viewFilter); };
    untrack(update);
    const timer = setInterval(update, 250);
    return () => clearInterval(timer);
  });

  $effect(() => {
    if (!active || details || spatialScope !== 'view') return;
    const view = viewFilter;
    const products = candidates;
    const ids = new Set<string>();
    let index = 0;
    let timer: ReturnType<typeof setTimeout>;
    function scan() {
      if (view) {
        // Give rendering and input a turn between batches, including when an
        // uncached catalog first arrives. Obsolete poses cancel remaining work.
        const deadline = performance.now() + 3;
        while (index < products.length && performance.now() < deadline) {
          const { product, bounds, latitude } = products[index++];
          if (bounds && view.overlaps(bounds, latitude)) ids.add(product.id);
        }
        if (index < products.length) {
          timer = setTimeout(scan, 0);
          return;
        }
      }
      if (ids.size !== inView.size || [...ids].some(id => !inView.has(id))) inView = ids;
    }
    timer = setTimeout(scan, 0);
    return () => clearTimeout(timer);
  });

  let latitude = $derived(selectedExtent?.latitude ?? 'geodetic');
  let previewKey = $derived.by(() => {
    if (!active) return '';
    const id = hovered || focused || productId;
    const product = id === productId ? selected : productWithCheck(rows.find(row => row.id === id));
    const extent = product && (id === productId ? selectedExtent : productExtent(product));
    return extent?.bounds && coverageKind(extent.bounds) === 'regional' ? JSON.stringify([extent.bounds, extent.latitude]) : '';
  });
  $effect(() => {
    if (!previewKey) return;
    const mesh = getRenderer()?.getBodyMesh(body);
    const [bounds, convention] = JSON.parse(previewKey) as [ImageryBounds, typeof latitude];
    mesh?.showImageryFootprint(bounds, convention);
    return () => mesh?.showImageryFootprint(null);
  });

  function watchCompatibility(node: HTMLLIElement, product: ImageryProduct) {
    if (!rows.find(row => row.id === product.id)?.requiresInspection) return;
    const observer = new IntersectionObserver(entries => {
      if (active && entries.some(entry => entry.isIntersecting) && !checks.has(product.id)) queueCheck(product.id);
    });
    observer.observe(node);
    return { destroy: () => observer.disconnect() };
  }

  function openDetails(id: string) {
    requestedProduct = undefined;
    listScroll = resultsList?.scrollTop ?? 0;
    choose(id);
    hovered = focused = '';
    details = true;
    void tick().then(() => browserRoot?.querySelector<HTMLButtonElement>('.details-back')?.focus());
  }

  async function backToResults() {
    details = false;
    await tick();
    resultsList?.scrollTo(0, listScroll);
    Array.from(resultsList?.querySelectorAll<HTMLButtonElement>('.product-row') ?? [])
      .find(node => node.dataset.product === productId)?.focus({ preventScroll: true });
  }

  function queueCheck(id: string, priority = false) {
    const queue = checksQueue;
    if (!queue || checks.get(id)?.status === 'checked' || !rows.some(row => row.id === id && row.requiresInspection)) return;
    const position = queue.waiting.indexOf(id);
    if (checks.get(id)?.status === 'checking' && position < 0) return;
    // Hiding rejected rows can expose more rows without any user action. Keep
    // that chain bounded and always allow an explicit inspection.
    if (!priority) {
      if (position >= 0 || queue.automatic >= MAX_AUTOMATIC_CHECKS) return;
      queue.automatic++;
    }
    if (position >= 0) queue.waiting.splice(position, 1);
    checks.set(id, { status: 'checking' });
    if (priority) queue.waiting.unshift(id);
    else queue.waiting.push(id);
    pumpChecks(queue);
  }

  function pumpChecks(queue: NonNullable<typeof checksQueue>) {
    if (queue.controller.signal.aborted) return;
    // A canceled inspection may still be waiting for a shared capabilities
    // request. Count that work until it settles, even across searches.
    while (checksInFlight < 2 && queue.waiting.length) {
      const id = queue.waiting.shift()!;
      const original = rows.find(product => product.id === id);
      if (!original) { checks.delete(id); continue; }
      checksInFlight++;
      const source = { kind: 'provider', provider: kind, product: id } as const;
      const signal = queue.controller.signal;
      void discoverImagery(body, source, { scene: sceneId(), signal }).then(({ products: [product] }) => {
        if (signal.aborted) return;
        if (!product) throw new Error('The provider returned no details for this layer.');
        checks.set(id, { status: 'checked', product: { ...product, thumbnailUrl: product.thumbnailUrl ?? original.thumbnailUrl,
          description: product.description ?? original.description, resolutionMeters: product.resolutionMeters ?? original.resolutionMeters,
          bounds: product.bounds ?? original.bounds, details: { ...original.details,
            ...Object.fromEntries(Object.entries(product.details ?? {}).filter(([, value]) => value !== undefined)) } } });
        if (id === productId) {
          choice = 0;
          date = product.time?.defaultDate ?? product.time?.end ?? '';
        }
        if (requestedProduct === id) {
          requestedProduct = undefined;
          if (active) void activateRow(id);
        }
      }).catch(error => {
        if (requestedProduct === id && !signal.aborted) requestedProduct = undefined;
        if (signal.aborted) return;
        const reason = error instanceof Error ? error.message : String(error);
        checks.set(id, error instanceof ImageryCompatibilityError
          ? { status: 'checked', product: { ...original, requiresInspection: false, unavailable: reason } }
          : { status: 'failed', message: reason });
      }).finally(() => {
        checksInFlight--;
        if (checksQueue) pumpChecks(checksQueue);
      });
    }
  }

  let addedRevision = $state(0);
  $effect(() => {
    if (!active) return;
    untrack(() => addedRevision++);
    return onViewerEvent('surface', event => { if (event.body === body) addedRevision++; });
  });
  const addedLayers = $derived.by(() => {
    void addedRevision;
    return getRenderer()?.getBodyMesh(body)?.imageryLayers ?? [];
  });
  function installedLayer(id: string) {
    return addedLayers.find(layer => layer.role !== 'base' && layer.runtime && layer.runtime.provider === (kind === 'wmts' ? null : kind)
      && layer.runtime.product === id && (kind !== 'wmts' || layer.source.endpoint === url.trim()));
  }

  function remove(id: string) {
    const layer = installedLayer(id);
    if (!layer) return;
    if (removeImagery(body, layer.id, { scene: sceneId() })) {
      message = '';
      announcement = `Removed ${layer.name}`;
    }
  }

  async function activateRow(id: string) {
    if (busy) return;
    if (installedLayer(id)) { remove(id); return; }
    const product = productWithCheck(rows.find(row => row.id === id));
    if (!product) return;
    if (product.requiresInspection && !product.unavailable) {
      requestedProduct = id;
      queueCheck(id, true);
      return;
    }
    if (product.unavailable || kind === 'wmts' || product.time || product.choices.length > 1) {
      openDetails(id);
      return;
    }
    choose(id);
    await add();
  }

  async function add() {
    if (busy || (productId && installedLayer(productId))) return;
    let request: ImagerySelection;
    if (kind === 'xyz' || kind === 'tms') {
      if (!registered) return;
      if (incompleteBounds) {
        message = 'Enter all four coverage bounds or leave them all blank.';
        return;
      }
      request = { kind, template: url.trim(), body, projection, latitudeConvention, levels, minZoom, tileSize,
        ...(bounds ? { bounds } : {}) };
    } else if (kind === 'wmts') {
      if (!selected || !canAdd) return;
      if (incompleteBounds) {
        message = 'Enter all four coverage bounds or leave them all blank.';
        return;
      }
      const option = planetary && grid ? { matrixSet: grid.matrixSet, format } : selected.choices[choice];
      if (!option) return;
      request = { kind, url: url.trim(), layer: selected.id, matrixSet: option.matrixSet, format: option.format,
        ...(planetary && manualGrid ? { registration: manualGrid } : {}),
        ...(bounds ? { bounds } : {}),
        ...(selected.time ? { time: { policy, ...(policy === 'fixed' ? { date } : {}) } } : {}) };
    } else {
      if (!selected || !canAdd) return;
      const option = selected.choices[choice];
      request = { kind: 'provider', provider: kind, product: selected.id,
        ...(option ? { choice: { matrixSet: option.matrixSet, format: option.format } } : {}),
        ...(selected.time ? { time: { policy, ...(policy === 'fixed' ? { date } : {}) } } : {}) };
    }
    busy = true;
    pendingProduct = productId;
    announcement = '';
    message = '';
    const controller = new AbortController();
    addRequest = controller;
    try {
      const layer = await addImagery(body, request, { scene: sceneId(), signal: controller.signal });
      if (!controller.signal.aborted) {
        if (layer.visible) announcement = `Added ${layer.name}`;
        else message = `Added ${layer.name} with visibility off because the active imagery limit was reached.`;
      }
    } catch (error) {
      if (!controller.signal.aborted) message = error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      pendingProduct = '';
    }
  }
</script>

{#snippet browserSelect<T extends string>(label: string, current: T, update: (value: NoInfer<T>) => void, options: readonly (readonly [NoInfer<T>, string])[], placeholder = '')}
  <Select.Root type="single" value={current} onValueChange={value => update(value as T)} disabled={busy}>
    <Select.Trigger size="sm" class="ui-control h-7 w-full min-w-0 flex-1 rounded border-border bg-surface-3 px-2 text-text-primary" aria-label={label}>
      <Select.Value>{options.find(([value]) => value === current)?.[1] ?? placeholder}</Select.Value>
    </Select.Trigger>
    <Select.Content align="start" class="max-h-64 rounded border border-border-strong bg-surface-2 p-1">
      {#each options as [value, name] (value)}<Select.Item {value} label={name}>{name}</Select.Item>{/each}
    </Select.Content>
  </Select.Root>
{/snippet}

{#snippet coverageFields(override: boolean)}
  <details class="rounded-md border border-border p-3">
    <summary class="cursor-pointer select-none rounded-sm font-medium focus-visible:outline-ring">{override ? 'Override coverage' : 'Regional coverage'}</summary>
    <div class="mt-3 grid grid-cols-2 gap-3">
      <label>West longitude (°) <input type="number" min="-180" max="180" step="any" bind:value={west} /></label>
      <label>East longitude (°) <input type="number" min="-180" max="180" step="any" bind:value={east} /></label>
      <label>South latitude (°) <input type="number" min="-90" max="90" step="any" bind:value={south} /></label>
      <label>North latitude (°) <input type="number" min="-90" max="90" step="any" bind:value={north} /></label>
    </div>
  </details>
{/snippet}

<section class="imagery-browser" class:result-mode={!details && !custom} aria-label="Browse imagery for {body}" bind:this={browserRoot}>
  <nav class="mb-2">
    {#if details}
      <button class="surface-crumb-back details-back" onclick={backToResults}><ChevronLeft size={13} /> Browse imagery</button>
    {:else}
      <button class="surface-crumb-back" onclick={onback}><ChevronLeft size={13} /> {body} imagery</button>
    {/if}
  </nav>
<form onsubmit={(event) => { event.preventDefault(); if (custom || (details && selected)) void add(); else if (kind === 'wmts' && !searched) void find(false); }}>
  <fieldset disabled={busy} class="flex flex-col gap-3">
    {#if !details}
      <div class="grid min-w-0 gap-1">
        <span>Source</span>
        <div class="flex min-w-0 items-center gap-1">
          {@render browserSelect('Source', kind, value => { kind = value; switchSource(); }, [
            ...providers.map(provider => [provider.id, provider.label] as const),
            ['wmts', 'WMTS GetCapabilities'], ['xyz', 'XYZ tile template'], ['tms', 'TMS tile template'],
          ])}
          {#if !custom && (kind !== 'wmts' || searched)}
            <Button class="ui-control size-7 shrink-0" variant="ghost" size="icon-sm" aria-label={snapshot ? 'Recheck services' : 'Refresh source'} title={snapshot ? 'Recheck services from the saved catalog' : 'Refresh source'} onclick={() => find(true)} disabled={pending}><RefreshCw /></Button>
          {/if}
        </div>
      </div>
      {#if kind === 'wmts' || custom}
        <label>
          {kind === 'wmts' ? 'GetCapabilities URL' : 'Tile template'}
          <input type="text" required bind:value={url} oninput={clearResults} maxlength="4096"
            placeholder={kind === 'wmts' ? 'https://…/WMTSCapabilities.xml' : 'https://…/{z}/{x}/{y}.png'} />
        </label>
      {/if}
    {/if}

    {#if custom}
      <div class="grid grid-cols-2 gap-3">
        <div class="grid min-w-0 gap-1"><span>Projection</span>
            {@render browserSelect('Projection', projection, value => projection = value, body.toLowerCase() === 'earth' ? [['geographic', 'Geographic'], ['web-mercator', 'Web Mercator']] : [['geographic', 'Geographic']])}
          </div>
        <div class="grid min-w-0 gap-1"><span>Latitude</span>
            {@render browserSelect('Latitude', latitudeConvention, value => latitudeConvention = value, [['geodetic', 'Geodetic'], ['planetocentric', 'Planetocentric']])}
          </div>
        <label>Levels <input type="number" min="1" max="23" step="1" required bind:value={levels} /></label>
        <label>Minimum zoom <input type="number" min="0" max={Math.max(0, levels - 1)} step="1" required bind:value={minZoom} /></label>
        <div class="grid min-w-0 gap-1"><span>Tile size</span>
            {@render browserSelect('Tile size', String(tileSize), value => tileSize = Number(value), [128, 256, 512, 1024].map(size => [String(size), size + ' px']))}
          </div>
      </div>
      {@render coverageFields(false)}
      <label class="flex items-start gap-2">
        <input type="checkbox" bind:checked={registered} />
        <span>This raster uses {body}’s body-fixed coordinates, east-positive longitude from −180° to 180°, and {kind === 'tms' ? 'south' : 'north'}-origin tile rows.</span>
      </label>
    {:else}
      {#if !details && (kind !== 'wmts' || searched)}
        <label>
          Search layers
          <input type="search" bind:value={search} oninput={queueSearch} maxlength="128" placeholder="Name or description" />
        </label>
        <div class="grid grid-cols-2 gap-2">
          <div class="grid min-w-0 gap-1"><span>Coverage</span>
            {@render browserSelect('Coverage', coverageFilter, value => { coverageFilter = value; changePage(0); }, [['all', 'All coverage'], ['global', 'Global / near-global'], ['regional', 'Regional'], ['unknown', 'Unknown']])}
          </div>
          <div class="grid min-w-0 gap-1"><span>Product type</span>
            {@render browserSelect('Product type', categoryFilter, value => { categoryFilter = value; changePage(0); }, [['all', 'All types'], ...Object.entries(categoryLabels)])}
          </div>
        </div>
        <div class="grid min-w-0 grid-cols-2 gap-2">
          <div class="grid min-w-0 gap-1"><span>Spatial scope</span>
            {@render browserSelect('Spatial scope', spatialScope, value => { spatialScope = value; changeSpatialScope(); }, [['all', 'Anywhere'], ['view', 'In current view'], ['region', 'Saved polygon bounds']])}
          </div>
          {#if spatialScope === 'region'}
            <div class="grid min-w-0 gap-1"><span>Polygon</span>
            {@render browserSelect('Polygon', regionId, value => { regionId = value; changeSpatialScope(); }, regions.map(region => [region.id, region.label]), 'Choose a polygon')}
          </div>
          {/if}
        </div>
        <label class="flex items-center gap-2">
          <input type="checkbox" bind:checked={showIncompatible} onchange={() => changePage(0)} /> Show incompatible layers
        </label>
        <div class="text-xs text-text-secondary" aria-live="polite">
          {#if snapshot}
            <details>
              <summary class="cursor-pointer">Showing products from a saved NASA catalog</summary>
              <p>Retrieved {snapshot.date}. The catalog contains {snapshot.indexedProducts} indexed layers and may omit products. Recheck services to verify compatibility against the current WMTS metadata.</p>
            </details>
          {/if}
          {#if spatialScope === 'view' && !bodyInView}
            Bring {body} into view to find imagery here.
          {:else if spatialScope === 'region' && !regionBounds}
            Choose a polygon from a geographic layer or draw one with the Draw tool.
          {:else if products.length}
            {pageStart + 1}–{pageStart + products.length} of {matches.length} {pending || incomplete ? 'matches found' : spatialScope === 'view' ? 'layers in view' : 'matches'}
          {:else if !pending && !incomplete}
            {spatialScope === 'view' ? 'No matching layers in the current view.' : spatialScope === 'region' ? 'No layers overlap the selected polygon bounds.' : 'No matching layers.'}
          {/if}
          {#if pending}<div>Searching… {rows.length ? `${rows.length} layers checked` : ''}</div>{/if}
          {#if incomplete}<div>Search incomplete.</div>{/if}
        </div>
        {#if products.length}
          <ul class="results" bind:this={resultsList} aria-label="Matching imagery layers">
            {#each products as product (product.id)}
              {@const check = checks.get(product.id)}
              {@const added = installedLayer(product.id)}
              {@const summary = rowSummary(product)}
              <li use:watchCompatibility={product} onpointerenter={() => hovered = product.id}
                onpointerleave={() => hovered = ''} onfocusin={() => focused = product.id}
                onfocusout={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) focused = ''; }}>
                <button class="product-row" type="button" data-product={product.id} aria-pressed={product.id === productId}
                  onclick={() => openDetails(product.id)} onkeydown={navigateResults}>
                  <span class="thumbnail" aria-hidden="true">
                    {#key product.thumbnailUrl}{#if product.thumbnailUrl}
                      <img src={product.thumbnailUrl} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer"
                        onerror={event => { event.currentTarget.setAttribute('hidden', ''); }} />
                    {/if}{/key}
                  </span>
                  <span class="result-content">
                    <span class="row-title" title={product.title}>{product.title}</span>
                    <small class="row-summary" title={summary}>{summary}</small>
                    {#if product.unavailable}
                      <small class="row-reason text-warning" title={product.unavailable}>{product.unavailable}</small>
                    {:else if pendingProduct === product.id}
                      <small class="row-status">Adding…</small>
                    {:else if check?.status === 'failed'}
                      <small class="row-status" title={check.message}>Compatibility check unavailable</small>
                    {:else if check?.status === 'checking'}
                      <small class="row-status">Checking…</small>
                    {/if}
                  </span>
                  <ChevronRight size={13} class="shrink-0" />
                </button>
                <span class="row-action-slot">
                  {#if added}
                    <Button variant="ghost" size="icon-sm" type="button" aria-label="Remove {product.title}" title="Remove added layer"
                      onclick={() => remove(product.id)}><Minus /></Button>
                  {:else if !product.unavailable || (planetary && product.wmtsGrids?.some(grid => !grid.unavailable && grid.formats.length))}
                    <Button variant="ghost" size="icon-sm" type="button" aria-label="Add {product.title}"
                      title={check?.status === 'failed' ? check.message : 'Add layer'}
                      onclick={() => void activateRow(product.id)}><Plus /></Button>
                  {/if}
                </span>
              </li>
            {/each}
          </ul>
          {#if pageStart || matches.length > PAGE_SIZE}
            <div class="flex gap-2">
              <Button variant="outline" size="sm" disabled={!pageStart} onclick={() => changePage(pageStart - PAGE_SIZE)}>Previous</Button>
              <Button variant="outline" size="sm" disabled={pageStart + PAGE_SIZE >= matches.length} onclick={() => changePage(pageStart + PAGE_SIZE)}>Next</Button>
            </div>
          {/if}
        {/if}
      {/if}
      {#if details && selected}
        <h3 class="wrap-anywhere text-base leading-snug font-semibold">{selected.title}</h3>
        {#if selected.thumbnailUrl}
          {#key selected.thumbnailUrl}
            <img class="detail-thumbnail" src={selected.thumbnailUrl} alt="" decoding="async" referrerpolicy="no-referrer"
              onerror={event => { event.currentTarget.setAttribute('hidden', ''); }} />
          {/key}
        {/if}
        {#if selected.description}<p class="wrap-anywhere">{selected.description}</p>{/if}
        <dl class="product-metadata">
          {#if selected.details?.category || selected.details?.productType}
            <dt>Product type</dt><dd>{selected.details.category ? categoryLabels[selected.details.category] : selected.details.productType}</dd>
          {/if}
          {#if selected.details?.mission}<dt>Mission</dt><dd>{selected.details.mission}</dd>{/if}
          {#if selected.details?.instrument}<dt>Instrument</dt><dd>{selected.details.instrument}</dd>{/if}
          <dt>Coverage</dt><dd title="Advertised bounds can include areas with no source pixels.">{coverageLabel(advertisedCoverage ?? null)}{advertisedCoverage && !sourceCoverage?.global ? ` · ${formatBounds(advertisedCoverage)}` : ''}</dd>
          {#if resolution(selected)}<dt>Resolution</dt><dd>{resolution(selected)}</dd>{/if}
        </dl>
        {#if advertisedCoverage && sourceCoverage?.localized}
          <div>
            <Button type="button" variant="outline" size="sm" onclick={() => flyToRegion(body, advertisedCoverage!, latitude)}><Crosshair /> Go to coverage</Button>
          </div>
        {/if}
        {#if planetary && grid && !frame}
          <p role="status">This surface has no fixed frame for source registration.</p>
        {:else if planetary && grid && !grid.registration}
          <p role="status" class="text-warning">This grid requires an explicit coordinate registration.</p>
        {:else if selected.unavailable}
          <p role="status" class="text-warning">{selected.unavailable}</p>
        {/if}
        <div class="flex flex-wrap items-center gap-2">
          {#if installedLayer(selected.id)}
            <Button type="button" variant="outline" size="sm" onclick={() => remove(selected!.id)}><Minus /> Remove layer</Button>
          {:else if needsInspection}
            {#if selectedCheck?.status === 'failed'}
              <p role="status" class="wrap-anywhere text-xs text-warning">{selectedCheck.message}</p>
              <Button type="button" size="sm" onclick={() => queueCheck(productId, true)}>Retry compatibility check</Button>
            {:else}
              <span role="status" class="text-xs">Checking compatibility…</span>
            {/if}
          {:else if !selected.unavailable || canAdd || registrationRequired}
            <Button type="button" size="sm" disabled={busy || !canAdd} onclick={add}>{busy ? 'Adding…' : 'Add layer'}</Button>
          {/if}
        </div>
        <ImagerySourceDetails>
          {#if selected.id !== selected.title}<dt>Product ID</dt><dd>{selected.id}</dd>{/if}
          {#if kind === 'wmts'}<dt>Service URL</dt><dd>{url}</dd>{/if}
          {#if selected.attribution}<dt>Attribution</dt><dd>{selected.attribution}</dd>{/if}
          {#if selected.license}<dt>License</dt><dd>{selected.license}</dd>{/if}
          {#if selected.details?.projection}<dt>Projection</dt><dd>{selected.details.projection}</dd>{/if}
          {#if selected.details?.registration}<dt>Registration</dt><dd>{selected.details.registration}</dd>{/if}
          {#if selected.details?.index}<dt>Discovery</dt><dd>{selected.details.index}</dd>{/if}
          {#if grid || selectedChoice}
            <dt>Matrix set</dt><dd>{grid?.matrixSet ?? selectedChoice?.matrixSet}</dd>
            <dt>Image format</dt><dd>{grid ? format : selectedChoice?.format}</dd>
            <dt>Source CRS</dt><dd>{grid?.crs ?? selectedChoice?.crs}</dd>
          {/if}
          {#if assumedFrame}
            <dt>Fixed frame</dt>
            <dd class="flex items-baseline gap-1">
              <span class="min-w-0">{frame} (assumed)</span>
              <Popover.Root>
                <Popover.Trigger type="button" class="shrink-0 self-center rounded-sm p-1 text-text-secondary hover:text-text-primary focus-visible:outline-ring" aria-label="About the assumed frame">
                  <Info size={14} />
                </Popover.Trigger>
                <Popover.Content portalProps={{ disabled: true }} side="bottom" align="end" sideOffset={4} class="w-56 p-3 text-xs">
                  The service does not specify its exact body-fixed frame. Display assumes {frame}.
                </Popover.Content>
              </Popover.Root>
            </dd>
          {/if}
          {#if advertisedCoverage}
            <dt>Bounds (W, S, E, N)</dt><dd>{advertisedCoverage.join(', ')} · {latitude}</dd>
          {:else if selected.advertisedBounds?.length && planetary}
            <dt>Advertised bounds</dt>
            <dd>{#each selected.advertisedBounds as box}<div>{box.crs ?? 'CRS unspecified'} · {box.lower.join(', ')} to {box.upper.join(', ')}</div>{/each}</dd>
          {/if}
          {#each selected.dimensions as dimension (dimension.id)}
            <dt>{dimension.id} default</dt><dd>{dimension.defaultValue}</dd>
          {/each}
        </ImagerySourceDetails>
        {#if kind === 'wmts' || selected.choices.length > 1}
          <details class="border-t border-border pt-2" open={registrationRequired}>
            <summary class="cursor-pointer select-none rounded-sm font-medium focus-visible:outline-ring">Advanced configuration</summary>
            <div class="mt-3 grid gap-3">
              {#if planetary && grid}
                {#if availableGrids.length > 1}<div class="grid min-w-0 gap-1"><span>Tile matrix set</span>
            {@render browserSelect('Tile matrix set', String(gridIndex), value => chooseGrid(Number(value)), availableGrids.map((option, i) => [String(i), option.matrixSet + ' · ' + option.crs]))}
          </div>{/if}
                {#if grid.formats.length > 1}<div class="grid min-w-0 gap-1"><span>Image format</span>
            {@render browserSelect('Image format', format, value => format = value, grid.formats.map(type => [type, type]))}
          </div>{/if}
                <details class="rounded-md border border-border p-3" open={registrationRequired}>
                  <summary class="cursor-pointer select-none rounded-sm font-medium focus-visible:outline-ring">{registrationRequired ? 'Required registration' : 'Override registration'}</summary>
                  <div class="mt-3 grid gap-3">
                    {#if !registrationRequired}
                      <label class="flex items-center gap-2 text-sm">
                        <input type="checkbox" bind:checked={manual} /> Use custom registration
                      </label>
                    {/if}
                    {#if manual || registrationRequired}
                      <fieldset aria-label="Planetary grid registration" class="grid grid-cols-1 gap-3 min-[400px]:grid-cols-2">
                        <label>Reference radius (m) <input type="number" min="1" step="any" bind:value={radiusMeters} /></label>
                        <div class="grid min-w-0 gap-1"><span>Projection</span>
            {@render browserSelect('Projection', matrixProjection, value => matrixProjection = value, [['geographic', 'Geographic degrees'], ['equirectangular', 'Equirectangular metres']], 'Choose projection')}
          </div>
                        <div class="grid min-w-0 gap-1"><span>Origin axis order</span>
            {@render browserSelect('Origin axis order', axisOrder, value => axisOrder = value, [['east-north', 'East, north'], ['north-east', 'North, east']], 'Choose axis order')}
          </div>
                        <div class="grid min-w-0 gap-1"><span>Latitude convention</span>
            {@render browserSelect('Latitude convention', matrixLatitude, value => matrixLatitude = value, [['geodetic', 'Geodetic'], ['planetocentric', 'Planetocentric']], 'Choose latitude convention')}
          </div>
                        {#if matrixProjection === 'equirectangular'}
                          <label>Origin longitude (°) <input type="number" min="-180" max="180" step="any" bind:value={originLongitude} /></label>
                          <label>Origin latitude (°) <input type="number" min="-90" max="90" step="any" bind:value={originLatitude} /></label>
                          <label>Standard parallel (°) <input type="number" min="-90" max="90" step="any" bind:value={standardParallel} /></label>
                        {:else if matrixProjection === 'geographic'}
                          <label>Scale reference radius (m) <input type="number" min="1" step="any" bind:value={scaleReferenceRadiusMeters} placeholder="Same as CRS radius" /></label>
                        {/if}
                      </fieldset>
                      <p class="text-xs text-text-secondary">Frame {frame} · east-positive longitude · north-origin rows · zero false easting and northing</p>
                    {/if}
                  </div>
                </details>
              {:else if selected.choices.length > 1}
                <div class="grid min-w-0 gap-1"><span>Tile matrix set and format</span>
            {@render browserSelect('Tile matrix set and format', String(choice), value => choice = Number(value), selected.choices.map((option, i) => [String(i), option.matrixSet + ' · ' + option.format + ' · ' + option.crs]))}
          </div>
              {/if}
              {#if kind === 'wmts'}{@render coverageFields(true)}{/if}
            </div>
          </details>
        {/if}
        {#if selected.time && (!selected.unavailable || grid)}
          <div class="text-xs">Service dates {selected.time.start} to {selected.time.end}</div>
          <div class="grid min-w-0 gap-1"><span>Date policy</span>
            {@render browserSelect('Date policy', policy, value => policy = value, [['latest', 'Latest available'], ['follow-simulation', 'Follow simulation'], ['fixed', 'Fixed date']])}
          </div>
          {#if policy === 'fixed'}<label>UTC date <input type="date" bind:value={date} min={selected.time.start} max={selected.time.end} /></label>{/if}
        {/if}
      {/if}
    {/if}
  </fieldset>
  <span class="sr-only" role="status">{announcement}</span>
  {#if message}
    <p role="status" class="wrap-anywhere text-xs text-warning">{message}</p>
  {/if}
  {#if custom || (kind === 'wmts' && !searched)}
    <div class="mt-3 flex flex-wrap justify-end gap-2">
      {#if custom}
        <Button type="submit" disabled={busy || !registered}>{busy ? 'Adding…' : 'Add layer'}</Button>
      {:else}
        <Button type="submit" disabled={pending}>Find layers</Button>
      {/if}
    </div>
  {/if}
</form>
</section>

<style>
  .imagery-browser { min-width: 0; min-height: 0; overflow: hidden auto; padding: var(--space-ui-3) var(--space-ui-4); }
  .result-mode { display: flex; flex-direction: column; }
  .result-mode form, .result-mode fieldset { display: flex; flex: 1; min-height: 0; flex-direction: column; }
  fieldset { min-width: 0; }
  .detail-thumbnail { width: 100%; max-height: 11rem; object-fit: contain; border-radius: var(--radius-control); }
  .product-metadata { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 0.25rem 0.65rem; }
  .product-metadata dt { color: var(--color-text-secondary); }
  .product-metadata dd { overflow-wrap: anywhere; }
  label:not(.flex) { display: grid; gap: 0.25rem; min-width: 0; }
  input:not([type="checkbox"]) {
    width: 100%; min-width: 0; padding: 0.35rem 0.5rem;
    border: 1px solid var(--color-border); border-radius: 4px; background: var(--color-control);
    color: var(--color-text-primary);
  }
  .results { margin: 0; min-height: 3rem; min-width: 0; overflow: hidden auto; scrollbar-gutter: stable; border-block: 1px solid var(--color-border); }
  .results li { display: flex; align-items: center; min-width: 0; }
  .product-row { flex: 1; min-width: 0; display: flex; align-items: center; gap: 0.5rem; text-align: left; padding: 0.4rem 0.35rem; }
  .result-content { flex: 1; min-width: 0; display: grid; grid-template-rows: 2.4em 1.15rem 1.05rem; overflow: hidden; }
  .row-title { line-height: 1.2; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
  .result-content small { color: var(--color-text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .result-content .row-reason { color: var(--color-warning); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .thumbnail { width: 2.75rem; height: 1.9rem; flex: none; border-radius: 0.25rem; background: var(--color-control); overflow: hidden; }
  .row-action-slot { width: 2.5rem; flex: none; display: flex; align-items: center; justify-content: center; }
  .thumbnail img { width: 100%; height: 100%; object-fit: contain; }
  .results li + li { border-top: 1px solid var(--color-border); }
  .results li:hover, .results li:focus-within, .results li:has(.product-row[aria-pressed="true"]) { background: var(--color-control); }
</style>
