/**
 * An answer checked against what the viewer published (#345): the model's
 * prose may say anything, but a number, a date or a "flyby" it states must
 * agree with a typed fact a read returned during the request. This is a check
 * for contradiction, not a judge of style. A sampled recovery must also
 * disclose its missing-data limit.
 */
import type { GoalReport } from './outcome.js';
import type { EventResultFact, ResultFact } from './agent.js';

const AU_KM = 1.495978707e8;
const SCALE: Record<string, number> = { thousand: 1e3, million: 1e6, billion: 1e9 };
/** "4,500 km", "3.48 billion kilometres", "1.2 AU", "1.8e8 km", "1.8 × 10^8 km". */
const DISTANCE = /(?<![\d.,])([+-]?(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?))(?:\s*(?:e|[×x]\s*10\^?)\s*([+-]?\d+))?\s*(thousand|million|billion)?\s*(km|kilomet(?:er|re)s?|m|met(?:er|re)s?|AU|astronomical units?)\b/gi;
const FLYBY = /\b(fly-?bys?|flew (?:past|by)|swing-?bys?|close (?:flyby|pass|encounter)|encounters?)\b/i;
const NEGATED = /\b(no|not|never|none|neither|nor|without|isn'?t|aren'?t|wasn'?t|weren'?t|didn'?t|doesn'?t|don'?t|cannot|can'?t|rather than|only)\b/i;
const DATE = /\b(\d{4})-(\d{2})-(\d{2})\b|\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),?\s+(\d{4})\b|\b(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})\b/g;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/** Distances an answer states, in km. */
export function statedDistancesKm(text: string): { text: string; km: number }[] {
  return [...text.matchAll(DISTANCE)].filter(m => !/^\s*(?:\/\s*s(?:ec(?:ond)?s?)?\b|per\s+seconds?\b|s[−-]1\b)/i.test(text.slice(m.index! + m[0].length))).map(m => {
    const base = Number(m[1].replace(/,/g, '')) * (m[2] ? 10 ** Number(m[2]) : 1) * (m[3] ? SCALE[m[3].toLowerCase()] : 1);
    return { text: m[0], km: /^a/i.test(m[4]) ? base * AU_KM : /^m/i.test(m[4]) ? base / 1000 : base };
  }).filter(d => Number.isFinite(d.km));
}

/** Calendar dates an answer states, as YYYY-MM-DD. */
export function statedDates(text: string): { text: string; day: string }[] {
  return [...text.matchAll(DATE)].map(m => {
    const [y, mo, d] = m[1] ? [m[1], m[2], m[3]] : m[4] ? [m[6], String(MONTHS.indexOf(m[4].toLowerCase()) + 1).padStart(2, '0'), m[5].padStart(2, '0')]
      : [m[9], String(MONTHS.indexOf(m[8].toLowerCase()) + 1).padStart(2, '0'), m[7].padStart(2, '0')];
    return { text: m[0], day: `${y}-${mo}-${d}` };
  });
}

const sentences = (text: string) => text.split(/(?<=[.!?;])\s+/);
const dayOf = (utc: string | null) => utc?.slice(0, 10) ?? null;
const dayDiff = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
const displayUtc = (value: string) => value.replace('T', ' ').replace(/(?:\.\d+)?Z$/, ' UTC');

/** A presentation attempt is a viewer outcome, independent of the measured interval. */
export function intervalPresentationNote(facts: readonly ResultFact[]): string {
  const incomplete = facts.flatMap(f => f.kind === 'event-result' && f.interval?.presentation === 'incomplete' ? [f.interval] : []);
  const labels = [...new Set(incomplete.map(i => `the ${i.eventKind} starting at ${displayUtc(i.startUtc)}`))];
  return labels.length ? `The viewer did not verify a complete camera presentation for ${labels.join(' and ')}.` : '';
}

/**
 * Where an answer contradicts the published facts. Distances must match a
 * published range, altitude, threshold or window within 5%; dates must fall
 * within a day of a published result or searched-window bound; a flyby claim
 * needs a result classified as an encounter.
 */
export function checkAnswer(text: string, facts: readonly ResultFact[], report?: GoalReport | null): string[] {
  const events = facts.filter((f): f is EventResultFact => f.kind === 'event-result');
  const issues: string[] = [];
  if (events.some(f => f.rangeKm !== null) && !facts.some(f => f.kind === 'sampled-range' || f.kind === 'sampled-profile')
    && /\b(?:largest|smallest|maximum|minimum)\s+(?:of|among)\s+\d+\s+(?:hourly|daily|uniform|1-hour)\s+samples\b/i.test(text)) {
    issues.push('Event Finder reports computed range turning-point candidates from a step-limited search, not an hourly sampled profile. Do not describe its event count as a sample count.');
  }
  const edges = events.filter(f => f.rangeLocation === 'interval-boundary' || f.rangeLocation === 'coverage-boundary');
  if (edges.length && edges.every(f => f.rangeLocation === 'interval-boundary') && sentences(text).some(s => {
    const claim = /\b(?:coverage[- ](?:boundary|edge|endpoint)|(?:boundary|edge|endpoint) of (?:the )?(?:loaded|source) coverage)\b/i.exec(s);
    return claim && !NEGATED.test(s.slice(0, claim.index));
  })) {
    issues.push('The measured maximum is at a search-window boundary. The result does not establish a source coverage endpoint.');
  }
  const current = facts.filter(f => f.kind === 'current-event').at(-1);
  if (current) for (const sentence of sentences(text)) {
    const claim = /\b(?:viewer|view)\s+(?:is\s+)?(?:still\s+)?(?:on|showing)\s+(?:the\s+)?([A-Z][A-Za-z0-9 -]{0,60}?)\s+(?:closest approach|farthest (?:point|result)|encounter|result)\b/.exec(sentence)?.[1]
      ?? /\b(?:the\s+)?([A-Z][A-Za-z0-9 -]{0,60}?)\s+(?:result|encounter)\s+is\s+still\s+(?:the one\s+)?(?:framed|shown|selected)\b/.exec(sentence)?.[1];
    if (claim && ![current.observer, current.target].some(n => n?.toLowerCase() === claim.toLowerCase())) issues.push(`The native selected event is ${current.observer ?? '?'}–${current.target ?? '?'} at ${current.utc}, not the claimed ${claim} result. Describe the comparison separately from the current selection.`);
  }
  for (const sentence of sentences(text)) {
    if (/first (?:observed )?(?:\w+ )?(?:periapsis|perijove|range minimum)[^.!?]{0,100}\b(?:is|was|marks|establishes)\b[^.!?]{0,60}\b(?:orbit |orbital )?insertion\b/i.test(sentence) && !NEGATED.test(sentence)) issues.push('The first observed periapsis in loaded data does not establish orbit insertion; use a sourced epoch or explicitly disclose the observed-periapsis scope.');
  }
  const placeDistances = facts.filter(f => f.kind === 'place-distance');
  if (placeDistances.length) {
    for (const d of statedDistancesKm(text)) if (!placeDistances.some(f => f.km !== null && Math.abs(d.km - f.km) <= Math.max(1e-6, f.km * 0.05))) issues.push(`"${d.text}" is not supported by the native mapped-point distance read.`);
    if (sentences(text).some(s => /\b(?:accuracy|accurate|precision|precise|uncertainty|error bound)\b/i.test(s) && !/\b(?:unknown|unavailable|not|no|cannot|doesn.t|does not|without)\b/i.test(s))) issues.push('Mapped-point registration and position accuracy are unknown; numerical display precision is not accuracy.');
    if (sentences(text).some(s => /\b(?:closest|minimum)\b/i.test(s) && /\b(?:at|on|was|is|occurs?|occurred)\b/i.test(s) && !/\b(?:unknown|unavailable|unsupported|not|no|cannot|can.t|doesn.t|does not|without)\b/i.test(s))) issues.push('A current mapped-point distance does not establish a closest time. No geographic-point time search ran.');
  }
  for (const c of report?.checks ?? []) {
    if (!c.slot.startsWith('view:') || c.ok === null) continue;
    const name=c.slot.slice(5);
    for (const sentence of sentences(text)) {
      const at=sentence.indexOf(name); if(at<0) continue;
      const claim=sentence.slice(at+name.length);
      const hidden=/^\s+(?:(?:is|remains)\s+)?(?:currently\s+)?(?:out of (?:frame|view)|not (?:visible|in (?:frame|view)))/i.test(claim);
      const shown=/^\s+(?:(?:is|remains)\s+)?(?:currently\s+)?(?:visible|in (?:frame|view))/i.test(claim);
      if (c.ok && hidden || c.ok === false && shown) issues.push(`${name}: the current viewer check says ${c.detail}; do not substitute an earlier/intermediate camera state.`);
    }
  }
  // Keep every epoch. A drawing observation supports drawing at that epoch,
  // never a comparison of image content. No pixel-comparison fact is currently
  // published by the host, so a positive content/weather claim is unsupported.
  const imagery = facts.filter(f => f.kind === 'imagery-state');
  for (const sentence of sentences(text).flatMap(s => s.split(/[,;]?\s+but\s+/i))) {
    if (!imagery.length || !/imagery|images?|overlays?|textures?|layers?|appearance|clouds?|pixels?|weather/i.test(sentence)) continue;
    const exclusive = /\bonly (?:thing|layer)\b[^.!?]*\bchang(?:e[ds]?|ing)\b/i.exec(sentence);
    if (exclusive && !/\b(?:not|cannot|can't|unknown|unverified)\b/i.test(sentence.slice(0,exclusive.index))) {
      issues.push('No independent visual comparison establishes that imagery was the only thing that changed. Report selected dates separately from observed appearance.');
      continue;
    }
    const qualified = /\b(?:not|no|cannot|can\x27t|unknown|unverified|unobserved|unconfirmed|haven\x27t|didn\x27t|may|might|could|whether|without)\b|not established/i.test(sentence);
    if (qualified) continue;
    const contentChange = /\b(?:appearance|clouds?|cloud patterns?|pixels?|image content|imagery content|weather)\b[^.!?]*\b(?:changed|changes|switched|differs?|different|evolved|moved)\b|\b(?:changed|changes|switched|differs?|different|evolved|moved)\b[^.!?]*\b(?:appearance|clouds?|cloud patterns?|pixels?|image content|imagery content|weather)\b/i.test(sentence);
    if (contentChange || /\bonly (?:thing|layer)\b[^.!?]*\bchang(?:e[ds]?|ing)\b/i.test(sentence)) {
      issues.push('Imagery drawing observations and selected dates do not establish changed image content or weather. No independent visual comparison was observed; explain that content change cannot be established.');
      continue;
    }
    const drawing = /\b(?:imagery|images?|overlays?|textures?|layers?|base)\b(?:\s+(?:is|are|was|were|now|both|fully|already|successfully|being|have|has|been|configured|and))*\s+(?:loaded|drawn|rendered|displayed)\b|\b(?:loaded|drawn|rendered|displayed)\s+(?:imagery|images?|overlays?|textures?|layers?)\b/i.test(sentence);
    if (!drawing) continue;
    for (const image of imagery) {
      const namedBodies = [...new Set(imagery.map(i => i.body))];
      if (namedBodies.length > 1 && !sentence.includes(image.body) && !image.layers.some(l => sentence.includes(l.name))) continue;
      const named = image.layers.filter(l => sentence.includes(l.name));
      if ((named.length ? named : image.layers.filter(l => l.visible)).some(l => !l.drawn)) {
        issues.push(`${image.body} imagery has no supporting current-view drawing observation for that claim at ET ${image.et}. Report configured layers and effective service dates; loaded/drawn imagery is not established at every inspected epoch.`);
        break;
      }
    }
  }
  const height = facts.filter(f => f.kind === 'height-analysis').at(-1);
  for (const m of text.matchAll(/\b(?:all|across|over)\s+(?:the\s+)?(\d+)\s+(?:[a-z][a-z'-]*\s+){0,3}?(flights?|hops?|activities|intervals?)\b/gi)) {
    const kind=/^activit/i.test(m[2])?'activity':m[2].toLowerCase().replace(/s$/,'');
    const inventory=facts.filter(f=>f.kind==='activity-inventory').filter(f=>text.toLowerCase().includes(f.object.toLowerCase())).at(-1);
    const expected=height?.requested || (inventory ? kind==='activity'||kind==='interval' ? Object.values(inventory.counts).reduce((a,b)=>a+b,0) : inventory.counts[kind] : undefined);
    if (expected!==undefined && Number(m[1])!==expected) issues.push(`The full native collection contains ${expected} requested intervals, not ${m[1]}. A bounded name-resolution candidate list is not the collection size.`);
  }
  if (height) {
    if (height.evaluated && height.temporalComplete===height.evaluated && height.completed<height.evaluated) {
      const n=height.evaluated;
      const compared=new RegExp(`\\b(?:all|every)\\s+${n}\\s+(?:flights?|intervals?)|${n}/${height.requested}|\\b(?:compared|analy[sz]ed|evaluated)\\s+(?:all\\s+)?${n}\\b|\\b${n}\\s+(?:flights?|intervals?)\\s+(?:were\\s+)?(?:compared|analy[sz]ed|evaluated|produced)`,'i');
      if (!compared.test(text)) issues.push(`State that all ${n} intervals were compared and produced candidates. ${height.completed} completed the sampled search; that numerical limit does not mean the other intervals were unexamined or lacked temporal coverage.`);
    }
    if (height.temporalComplete!==undefined) {
      for (const m of text.matchAll(/(?:only\s+)?(\d+)\s+(?:of\s+\d+\s+)?(?:flights?|intervals?)\s+(?:(?:were|are|have|had)\s+)?(?:(?:fully|completely)\s+covered|(?:complete|full|gap-free)\s+(?:temporal\s+)?coverage)/gi)) {
        if (Number(m[1])!==height.temporalComplete) issues.push(`Temporal coverage is complete for ${height.temporalComplete} intervals at the source epoch encoding precision; numerical search limits are separate. Do not call the numerical-completion count the covered-flight count.`);
      }
    }
    if (height.evaluated && height.evaluated>height.completed) {
      const subset=new RegExp(`\\b(?:highest|lowest|best|maximum|minimum)\\b[^.!?]{0,100}\\b(?:of|among)\\s+(?:the\\s+)?${height.completed}\\s+(?:flights?|intervals?|results?)\\b`,'i');
      const gapFreeSubset=/\b(?:highest|lowest|best|maximum|minimum)\b[^.!?]{0,50}\b(?:of|among)\b[^.!?]{0,80}\b(?:fully measured|fully covered|gap-free|without gaps)\b/i;
      if (subset.test(text)||gapFreeSubset.test(text)) issues.push(`The candidate compares all ${height.evaluated} returned interval candidates, including partial ones; ${height.completed} counts sampled-complete searches, not the comparison subset. State that distinction.`);
    }
    for (const m of text.matchAll(/\b(?:analy[sz]ed|evaluated|compared|covered)\s+(?:only\s+)?(\d+)\s+(?:of\s+(?:the\s+)?\d+\s+)?(?:flights?|intervals?|activities)\b/gi)) {
      const context=text.slice(Math.max(0,m.index!-18),m.index!+m[0].length+30);
      if(height.evaluated && Number(m[1])!==height.evaluated && !/fully|completely|gap-free|without (?:detected )?gaps|no detected gaps/i.test(context)) issues.push(`All ${height.evaluated} intervals produced candidates; ${height.completed} is the sampled-complete count, not how many were analyzed. State both counts accurately.`);
    }
    for(const m of text.matchAll(/\b(?:after|only)\s+(\d+)\s+of\s+\d+\s+(?:flights?|intervals?|activities)\b/gi)) {
      if(height.evaluated && Number(m[1])!==height.evaluated && /budget|allowance/i.test(text)) issues.push(`The collection produced ${height.evaluated} interval candidates. Local numerical limits did not stop it after ${m[1]} intervals; ${height.completed} counts sampled-complete searches.`);
    }
    if (height.budgetExhausted===false && /\bbudget\s+(?:(?:was|is|has been|had been)\s+)?(?:ran out|run out|exhausted|reached|used up)|\b(?:ran|run)\s+out\s+of\s+(?:its |the |work |evaluation )*budget\b/i.test(text)) issues.push('No numerical work-budget exhaustion was reported. Explain the actual coverage gaps instead of inventing a budget failure.');
    if (height.terrainSourceKnown && /\bterrain source\s+(?:(?:is|was)\s+)?(?:not (?:identified|known)|unknown|unidentified)/i.test(text)) issues.push('The result used an identified versioned physical terrain source. Its private identifier may be withheld from Ask; that does not make the source unidentified or its accuracy certified.');
    if (height.sourceKind==='estimated-reconstruction' && !/estimated|reconstruct|not\s+(?:3D\s+)?telemetry/i.test(text)) issues.push('The trajectory source is an estimated reconstruction, not telemetry. State that provenance with the numerical result.');
    if (height.sourceKind==='synthetic' && !/synthetic|demo/i.test(text)) issues.push('The numerical source is synthetic. State that provenance with the result.');
    if (sentences(text).some(s => /\b(?:certified|verified|true|exact)\s+(?:global\s+)?(?:maximum|minimum|highest|lowest|winner)\b/i.test(s) && !NEGATED.test(s))) issues.push('Height extrema are sampled and locally refined; no certified global height error or physical accuracy is available.');
    if (!height.winner && height.status!=='clarification' && sentences(text).some(s => !s.includes('?') && /\b(?:highest|lowest|winner|maximum|minimum)\b/i.test(s) && /\b(?:all|every|entire)\b/i.test(s) && !/\b(?:sampled|available|covered|partial|candidate)\b/i.test(s) && !NEGATED.test(s))) issues.push('Incomplete or unexecuted height scope cannot establish a collection winner. State the actual limitation and completed/requested interval counts.');
  }
  const authored=facts.filter(f=>f.kind==='authored-viewpoint');
  if (authored.length && !events.length && !facts.some(f=>f.kind==='sampled-range')) {
    for (const date of statedDates(text)) if (!authored.some(f=>dayOf(f.utc)===date.day)) issues.push(`"${date.text}" matches no authored viewpoint date read in this request.`);
  }
  const existence = facts.filter(f => f.kind === 'scene-existence');
  for (const sentence of sentences(text).filter(s => /exist|scene|configur/i.test(s))) {
    const later = /\b(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|hours?|hrs?)(?:\s*(?:and\s*)?(\d+(?:\.\d+)?)\s*(seconds?|secs?|s))?\s+later\b/ig;
    for (const m of sentence.matchAll(later)) {
      const unit = /^h/i.test(m[2]) ? 3600 : /^m/i.test(m[2]) ? 60 : 1;
      const seconds = Number(m[1]) * unit + Number(m[3] ?? 0);
      const tolerance = Math.max(1, m[3] ? 0.5 : unit / 2);
      if (existence.length && !existence.some(f => Math.abs(f.secondsBeforeStart - seconds) <= tolerance)) issues.push('The relative scene-existence time contradicts the returned ET difference. Quote the configured start UTC or the provided seconds-before-start; this is a rendering boundary, not a physical release time.');
    }
  }
  const profiles = facts.filter(f => f.kind === 'sampled-profile');
  const plottedGaps = profiles.filter(p => p.plot?.visible && p.plot.missing > 0);
  if (plottedGaps.length && !/\b(?:plot|trace|timeline)[^.!?]*(?:gap|missing)|\b(?:gap|missing)[^.!?]*(?:plot|trace|timeline)/i.test(text)) issues.push('The visible native plots contain missing-data gaps, separate from the bounded numerical sample interval. Disclose those plot gaps.');
  const samples = facts.filter(f => f.kind === 'sampled-range');
  const sampled = samples.filter(f => f.eventSearchUnavailable || f.missing > 0).at(-1);
  const countWords = ['zero','one','two','three','four','five','six','seven','eight','nine','ten','eleven','twelve','thirteen','fourteen','fifteen','sixteen','seventeen','eighteen','nineteen','twenty'];
  const countText = text.replace(/\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\b/gi, word => String(countWords.indexOf(word.toLowerCase())));
  for (const p of profiles.filter(p => p.missing > 0)) {
    if (!new RegExp(`\\b${p.missing}\\s+(?:missing|(?:sample|position)s? missing)\\b|\\bmissing (?:samples?|positions?)\\s*[:=]?\\s*${p.missing}\\b|\\b${p.missing}/${p.count}\\s+(?:missing|gaps?)\\b`, 'i').test(countText)) issues.push(`The ${p.quantity} series has ${p.missing} missing samples out of ${p.count}; disclose its own missing count, not only the range series coverage.`);
  }
  const disclosedMissing = sampled && new RegExp(`\\b${sampled.missing}\\s+(?:missing|(?:sample|position)s? missing)\\b|\\bmissing (?:samples?|positions?)\\s*[:=]?\\s*${sampled.missing}\\b${sampled.missing === 0 ? '|\\b(?:no|zero|none)\\s+(?:missing|gaps?)\\b|\\bgaps?\\s*[:=]?\\s*(?:0|none)\\b' : ''}`, 'i').test(countText) || sampled && new RegExp(`\\b${sampled.missing}/${sampled.count}\\s+(?:missing|gaps?)\\b`, 'i').test(countText);
  if (sampled && !disclosedMissing) issues.push(`The sampled alternative omits its missing-data limit: report ${sampled.missing} missing samples out of ${sampled.count}; do not infer continuous coverage.`);
  if (samples.length && !events.length) {
    const unsupported = sentences(text).find(s => /\b(?:true|exact|verified|confirmed|actual)\s+(?:physical\s+)?(?:separation|release|detachment|contact|touchdown)\b/i.test(s) && !NEGATED.test(s) && !/\b(?:not|cannot|can't|doesn't|does not|unresolved|unknown|uncertain|unconfirmed)\b/i.test(s));
    if (unsupported) issues.push('Sampled center distances cannot establish a true/exact/verified physical transition. Describe sampled relative motion and its cadence as evidence consistent with a transition, not a certified release or contact time.');
  }
  if (!events.length && !samples.length) return issues;
  const windows = facts.filter(f => f.kind === 'event-window');
  // 1 AU is a unit people compare against, not a claim.
  const known = [...(events.length ? [AU_KM] : []), ...events.flatMap(f => [f.rangeKm, f.altitudeKm, f.thresholdKm]), ...windows.map(w => w.maxRangeKm), ...samples.flatMap(s => [s.minimumKm, ...(s.samples ?? []).map(v => v.km)])].filter((v): v is number => typeof v === 'number' && v >= 0);
  for (const d of statedDistancesKm(text)) {
    // Rounded speech ("about 1 AU", "3.5 billion km") is fine; an unsupported number is not.
    if (!known.some(k => Math.abs(d.km - k) <= (events.length ? 0.05 * k + 0.5 : Math.max(1e-6, 0.05 * k)))) issues.push(`"${d.text}" matches no distance the viewer reported (${[...new Set([...events.flatMap(f => [f.rangeKm, f.altitudeKm]), ...samples.map(s => s.minimumKm)].filter((v): v is number => typeof v === 'number'))].slice(0, 6).map(v => `${v.toPrecision(4)} km`).join(', ')})`);
  }
  const intervalEpochs = events.flatMap(f => f.interval ? [f.interval.startUtc, f.interval.endUtc] : []);
  const days = [...intervalEpochs.map(dayOf), ...profiles.flatMap(p => [...p.samples.map(s => dayOf(s.utc)), dayOf(p.plot?.startUtc ?? null), dayOf(p.plot?.endUtc ?? null)]), ...events.map(f => dayOf(f.utc)), ...windows.flatMap(w => [dayOf(w.startUtc), dayOf(w.endUtc)]), ...samples.flatMap(s => [dayOf(s.minimumUtc), dayOf(s.startUtc), dayOf(s.endUtc), ...(s.samples ?? []).map(v => dayOf(v.utc))])].filter((v): v is string => !!v);
  for (const d of statedDates(text)) if (days.length && !days.some(k => dayDiff(k, d.day) <= 1)) issues.push(`"${d.text}" matches no date the viewer reported`);
  // Calendar timestamps are compared at the precision the answer actually states.
  // Dates alone keep the existing one-day tolerance; a stated clock time must
  // match a published epoch/window bound within a second or displayed minute.
  const epochs = [...intervalEpochs, ...profiles.flatMap(p => [...p.samples.map(s => s.utc), p.plot?.startUtc, p.plot?.endUtc]), ...events.map(e => e.utc), ...windows.flatMap(w => [w.startUtc, w.endUtc]), ...samples.flatMap(s => [s.minimumUtc, s.startUtc, s.endUtc, ...(s.samples ?? []).map(v => v.utc)])].filter((v): v is string => !!v).map(Date.parse).filter(Number.isFinite);
  const timestamps = /\b(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:Z|\s*UTC)?\b/g;
  for (const m of text.matchAll(timestamps)) {
    const epoch = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4] ?? '00'}.${m[5] ?? '000'}Z`);
    const tolerance = m[4] ? 1000 : 60000;
    if (epochs.length && !epochs.some(e => Math.abs(e - epoch) < tolerance)) issues.push(`"${m[0]}" matches no epoch the viewer reported`);
  }
  const ets = [...profiles.flatMap(p => p.samples.map(s => s.et)), ...samples.flatMap(s => [s.minimumEt, ...(s.samples ?? []).map(v => v.et)])];
  for (const m of text.matchAll(/\bET\s*([+-]?\d+(?:\.\d+)?)/g)) {
    if (ets.length && !ets.some(e => Math.abs(e - Number(m[1])) <= 1)) issues.push(`"${m[0]}" matches no sampled epoch the viewer reported`);
  }
  // An overall decrease can contain a rebound; a steady/monotonic claim cannot.
  const history = [...(samples.at(-1)?.samples ?? [])].sort((a,b) => a.et-b.et);
  for (const sentence of sentences(text)) {
    const trend = /(?:fell|decreased?|declined?|dropped?)\s+(?:steadily|monotonically)|(?:steadily|monotonically)\s+(?:fell|decreased?|declined?|dropped?)/i.test(sentence) ? -1
      : /(?:rose|increased?|grew)\s+(?:steadily|monotonically)|(?:steadily|monotonically)\s+(?:rose|increased?|grew)/i.test(sentence) ? 1 : 0;
    if (trend && !NEGATED.test(sentence) && history.some((v,i) => i > 0 && trend * (v.km-history[i-1].km) < -Math.max(1e-6, history[i-1].km*0.01))) issues.push('The claimed steady/monotonic trend contradicts a reversal in the returned samples. Describe the overall change and rebound instead.');
  }
  const classified = events.filter(f => f.encounter !== null);
  if (classified.length && classified.every(f => f.encounter === false)) {
    // Names quoted from the catalog ("Mars Flyby (2026-05-15)") are not claims.
    const claim = sentences(text.replace(/["“][^"”]*["”]/g, '')).find(s => FLYBY.test(s) && !NEGATED.test(s));
    if (claim) {
      const f = classified[0];
      issues.push(`"${claim.trim().slice(0, 120)}" presents a flyby, but every result is outside the ${f.criterion === 'sphere-of-influence' ? `${f.criterionBody}'s sphere of influence (${f.thresholdKm?.toExponential(2)} km)` : `encounter limit (${f.thresholdKm} km)`}: distant range minima, not flybys`);
    }
  }
  return issues;
}

/** A plain account of published event or sampled-range facts: what the host shows when the model's answer contradicts them. */
export function factSummary(facts: readonly ResultFact[], report?: GoalReport | null): string {
  const height = facts.filter(f => f.kind === 'height-analysis').at(-1);
  if (height?.status==='clarification') return height.message;
  const metric=height?.metric==='heightAbovePhysicalTerrain'?'geodetic-normal physical terrain clearance':height?.metric==='heightAboveReferenceEllipsoid'?'reference-ellipsoid height':height?.metric==='radialHeightAboveReferenceSphere'?'radial reference-sphere height':height?.metric;
  const budget=height?.budgetLimitedIntervals?` ${height.budgetLimitedIntervals} ${height.budgetLimitedIntervals===1?'interval exhausted its':'intervals exhausted their'} numerical allowance.`:'';
  const terrain=height?.terrainSourceKnown?' A versioned physical terrain source was used.':'';
  const source=height?.sourceKind==='estimated-reconstruction'?' Source is an estimated reconstruction, not telemetry.':height?.sourceKind==='synthetic'?' Source is synthetic.':'';
  if (height?.candidate && !height.winner) return `${height.evaluated}/${height.requested} intervals produced numerical candidates; ${height.temporalComplete??height.completed} have complete temporal coverage${height.endpointReconciledIntervals ? ` at source epoch encoding precision (${height.endpointReconciledIntervals} intervals have disclosed Julian-date endpoint equivalences)` : ''}. ${height.numericalComplete??height.completed} ${height.numericalComplete===undefined ? 'have sampled-complete results' : 'completed numerical search'}. The best available sampled ${metric} candidate is ${height.candidate.value} km at ${height.candidate.utc} (${height.candidate.activityId??height.candidate.object}); ${height.gapIntervals} intervals have declared trajectory gaps up to ${height.maximumGapSeconds} seconds.${height.unavailableSampleIntervals ? ` ${height.unavailableSampleIntervals} intervals have unavailable evaluated samples.` : ''}${budget}${height.budgetLimitedIntervals ? ' A numerically limited interval could contain a higher value.' : ''} No full-scope winner or global error bound is established.${source}${terrain}${height.shown?' The viewer is paused at this candidate with its vehicle selected and tracked.':''}`;
  if (height) return height.winner ? `${height.completed}/${height.requested} requested intervals have sampled-complete results. The sampled and locally refined ${metric} result for ${height.winner.object} is ${height.winner.value} km at ${height.winner.utc}${height.winner.activityId ? ` (${height.winner.activityId})` : ''}. Global height error and source accuracy are not certified; navigation is a separate viewer outcome.${source}${terrain}`
    : `${height.message} ${height.completed}/${height.requested} requested intervals completed; no collection winner was established.`;
  const placeDistance = facts.filter(f => f.kind === 'place-distance').at(-1);
  if (placeDistance) return placeDistance.km === null ? 'The native current distance to the mapped reference point is unavailable. No numerical estimate, position accuracy or closest time is established.'
    : `The native current straight-line distance from ${placeDistance.object} to the mapped reference point is ${Number(placeDistance.km.toPrecision(6))} km at ${placeDistance.utc}, in ${placeDistance.frame ?? 'the declared body-fixed frame'} on the declared ${placeDistance.datum?.verticalDatum ?? 'reference'} datum. Mapped height defaults to the reference shape when absent; this is not distance to a crater rim or physical terrain. Position accuracy and source registration are unknown. No closest-time search to this geographic point is supported.`;
  const intervals = facts.filter(f => f.kind === 'event-result').flatMap(f => f.interval ? [f.interval] : []);
  const interval = intervals.filter(i => i.presentation).at(-1) ?? intervals[0];
  if (interval) {
    const { bodies, window } = interval;
    const subject = interval.eventKind === 'occultation'
      ? `${bodies.front} blocked ${bodies.back} as seen from ${bodies.observer}`
      : `The viewer computed a ${interval.eventKind} interval`;
    const inView = report?.checks.some(c => c.slot === 'eventFramed' && c.ok === true) &&
      report?.checks.some(c => c.slot === 'clock' && c.ok === true) &&
      report?.checks.some(c => c.slot === 'event' && c.ok === true);
    const presentation = interval.presentation === 'incomplete' && !inView ? ' I couldn’t complete the camera view.'
      : interval.presentation === 'incomplete' ? ' The camera reached the interval. Drawing is still unverified.' : '';
    const duration = Number((interval.durationSeconds / 60).toPrecision(3));
    const count = interval.resultCount === 1 ? 'one interval' : `${interval.resultCount} intervals`;
    return `${subject} from **${displayUtc(interval.startUtc)}** to **${displayUtc(interval.endUtc)}** (about ${duration} minutes${interval.state ? `, ${interval.state}` : ''}). The search returned ${count} between ${displayUtc(window.start)} and ${displayUtc(window.end)}.${presentation}`;
  }
  const events = facts.filter((f): f is EventResultFact => f.kind === 'event-result' && f.rangeKm !== null);
  const sampled = facts.filter(f => f.kind === 'sampled-range').at(-1);
  // A paired range/range-rate history is already computed by the native
  // sampler. Preserve that evidence when replacing a contradictory answer;
  // a universal minimum-only fallback discards the comparison the person sees.
  const rate = facts.filter(f => f.kind === 'sampled-profile').filter(f => f.quantity === 'range-rate' && f.unit === 'km/s').at(-1);
  const history = rate && facts.filter(f => f.kind === 'sampled-range').filter(f => f.startUtc === rate.startUtc && f.endUtc === rate.endUtc
    && [f.observer,f.target].every(n => [rate.observer,rate.target].includes(n))).at(-1);
  const rates = rate?.samples.filter((s): s is typeof s & { value: number } => s.value !== null) ?? [];
  if (!events.length && history && rate && rates.length > 1 && history.samples?.length) {
    const first = history.samples[0], last = history.samples.at(-1)!;
    const value = (v: number) => Number(v.toPrecision(6));
    const plot = rate.plot;
    const plotText = plot ? ` Native plotted interval ${plot.startUtc} to ${plot.endUtc}: ${plot.missing} missing points on a ${plot.count}-point display grid (intentional clipping excluded); ${plot.missing ? 'plot gaps remain separate from this bounded read' : 'no missing points were observed inside this plotted interval; this is not a continuous-coverage certificate'}.` : '';
    return `${history.observer}–${history.target} native range/range-rate profiles sampled over ${history.startUtc} to ${history.endUtc}: ${history.count} range samples (${history.missing} missing), ${rate.count} rate samples (${rate.missing} missing). The first and last available range rates are ${value(rates[0].value)} and ${value(rates.at(-1)!.value)} km/s; negative means closing, positive means opening. Center distance goes from ${value(first.km)} km through a sampled minimum of ${value(history.minimumKm)} km to ${value(last.km)} km. These samples do not certify a physical event or surface clearance.${plotText}`;
  }
  if (sampled && (!events.length || sampled.eventSearchUnavailable)) {
    const max = sampled.maximumKm !== undefined ? ` The maximum among them is ${sampled.maximumKm} km at ${sampled.maximumUtc} (ET ${sampled.maximumEt}).` : '';
    return `${sampled.eventSearchUnavailable ? 'Event Finder could not compute the requested event because a SPICE frame dependency is unavailable. ' : ''}The minimum among ${sampled.count} returned ${sampled.observer}–${sampled.target} center-distance samples from ${sampled.startUtc} to ${sampled.endUtc} (${sampled.missing} missing) is ${sampled.minimumKm} km at ${sampled.minimumUtc} (ET ${sampled.minimumEt}).${max} These are approximate sampled extrema, not a verified closest approach, physical surface clearance or touchdown.`;
  }
  if (!events.length) {
    const current = facts.filter(f => f.kind === 'current-event').at(-1);
    if (current?.query) return `The native selected event is ${current.observer ?? '?'}–${current.target ?? '?'}; the clock is at ${current.utc}. Earlier results remain comparison references, not the current selection.`;
    const images = facts.filter(f => f.kind === 'imagery-state');
    if (images.some(i => i.layers.length) && !facts.some(f => ['scene-existence','authored-viewpoint','activity-inventory'].includes(f.kind))) return images.map(image => `${image.body} at ET ${image.et}: ${image.layers.length} configured imagery layers. ${image.layers.filter(l => l.date).map(l => `${l.name} has selected ${l.semantics === 'unspecified' ? 'service' : l.semantics === 'valid' ? 'validity' : 'acquisition'} date ${l.date}${l.pending ? ' (pending)' : ''}${l.illumination === 'baked' ? '; acquisition lighting is baked into the image' : ''}.`).join(' ')} ${image.layers.some(l => l.drawn) ? 'Drawing was observed for some layers; this does not establish that every configured layer contributes here.' : 'No current-view drawing of those layers was observed.'}`).join(' ') + ' Selected dates and drawing at both times do not establish changed pixels or weather; no independent visual comparison was observed.';
    const existence = facts.filter(f => f.kind === 'scene-existence').at(-1);
    const authored=facts.filter(f=>f.kind==='authored-viewpoint').at(-1);
    const inventory=facts.filter(f=>f.kind==='activity-inventory').at(-1);
    return existence ? `The clock is at ET ${existence.observedEt}. ${existence.object}'s configured scene existence starts at ${existence.startUtc ?? `ET ${existence.startEt}`}, ${existence.secondsBeforeStart.toFixed(3)} seconds later. It is not independently drawn at this earlier time. This is a rendering boundary, not a measured release event.` : authored ? `The authored scene viewpoint "${authored.name}" has time ${authored.utc}. This is a catalog annotation, not a computed physical event.` : inventory ? `${inventory.object} has ${Object.entries(inventory.counts).map(([kind,total])=>`${total} enabled ${kind} activities`).join(', ')} in the native catalog. A bounded name-resolution list is not the full collection or a numerical result.` : (report?.checks.filter(c => c.slot.startsWith('view:') && c.ok !== null).map(c=>c.detail).join('; ') ? `Current viewer check: ${report!.checks.filter(c=>c.slot.startsWith('view:') && c.ok !== null).map(c=>c.detail).join('; ')}. This establishes the final framing, not whether the requested camera improvement was achieved.` : '');
  }
  const range = (km: number) => km >= 1e6 ? `${km.toExponential(2)} km` : `${Number(km.toPrecision(6)).toLocaleString('en-US', { maximumSignificantDigits: 6 })} km`;
  const farthest = events.filter(f => f.extremum === 'maximum');
  const latest = events.at(-1)!;
  if (latest.extremum === 'maximum') {
    const top = farthest.reduce((a, b) => (b.rangeKm! > a.rangeKm! ? b : a));
    const edge = facts.filter(f => f.kind === 'range-edge').at(-1);
    if (top.rangeLocation === 'coverage-boundary' || top.rangeLocation === 'interval-boundary') {
      const boundary = top.rangeLocation === 'coverage-boundary' ? 'a source coverage boundary' : 'a search-window boundary';
      return `The viewer's largest evaluated ${top.observer ?? ''}–${top.target ?? ''} center range is ${range(top.rangeKm!)} at ${top.utc ?? 'unknown UTC'}, ${boundary}. The step-limited search is not a certified global maximum.`;
    }
    const edgeLocation = edge?.location === 'coverage-boundary' ? 'source coverage boundary' : 'search-window boundary';
    return `The viewer's farthest ${top.observer ?? ''}–${top.target ?? ''} turning point is ${range(top.rangeKm!)} center to center${top.utc ? ` on ${top.utc.slice(0, 10)}` : ''}: the largest computed range maximum in the searched window, not an all-time maximum.${edge ? ` The range is larger, ${range(edge.km)}, at the ${edge.utc.slice(0, 10)} ${edgeLocation}.` : ''}`;
  }
  const minima = events.filter(f => f.extremum !== 'maximum');
  const closest = minima.reduce((a, b) => (b.rangeKm! < a.rangeKm! ? b : a));
  const kind = closest.encounter === true ? 'a flyby' : closest.encounter === false ? 'a distant range minimum, not a flyby' : 'a closest approach';
  return `The viewer's closest ${closest.observer ?? ''}–${closest.target ?? ''} result is ${range(closest.rangeKm!)}${closest.utc ? ` on ${closest.utc.slice(0, 10)}` : ''}: ${kind}${closest.criterion === 'sphere-of-influence' && closest.thresholdKm ? ` (${closest.criterionBody}'s sphere of influence is ${range(closest.thresholdKm)})` : ''}.`;
}
