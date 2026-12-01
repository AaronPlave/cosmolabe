/** Exercise the deployed Ask transport through the real viewer. Requires an Ask-enabled dev server. */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { etFromCalendarString } from '@cosmolabe/core';
import { phaseScopeCases } from './ask-benchmark/product-exploration.mjs';
import { viewerBrowserOptions } from './lib/viewer-browser.mjs';

const output = process.env.ASK_382_OUTPUT ?? '/tmp/382-live';
const base = process.env.CL_VIEWER_URL ?? 'http://127.0.0.1:5797/';
mkdirSync(output, { recursive: true });
const browser = await chromium.launch(viewerBrowserOptions());
const cases = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  if (process.env.ASK_382_TRACE) {
    page.on('pageerror', error => console.error(error));
    page.on('requestfailed', request => console.error(request.url(), request.failure()?.errorText));
    page.on('response', response => { if (response.status() >= 400) console.error(response.status(), response.url()); });
  }
  async function waitForPanel(compact) {
    // The shared shell remounts tool panels when it switches layouts.
    await page.waitForFunction(narrow => {
      const panel = document.querySelector('.ask')?.closest('.instrument');
      return panel && panel.classList.contains('w-full') === narrow && getComputedStyle(panel).opacity === '1';
    }, compact);
  }
  async function open(catalog, object) {
    if (process.env.ASK_382_TRACE) console.log('opening', catalog);
    await page.goto(`${base}?catalog=test-catalogs/${catalog}`);
    await page.waitForFunction(name => window.cosmo?.getScene()?.ready && window.cosmo.listObjects().includes(name), object, { timeout: 120000 });
    await page.evaluate(async () => {
      const path = p => performance.getEntriesByType('resource').map(r => r.name).find(u => new URL(u).pathname === p);
      window.__ask382 = await import(path('/src/lib/ask/ask.svelte.ts'));
      const shell = await import(path('/src/lib/shell.svelte.ts'));
      shell.openTool('ask');
      window.cosmo.setPlaying(false);
    });
    await waitForPanel(false);
  }
  async function ask(id, prompt, status = 'done') {
    if (process.env.ASK_382_TRACE) console.log('asking', id);
    const before = await page.evaluate(() => ({ et: window.cosmo.getTime(), selected: window.cosmo.getEventVisualization()?.selected ?? null }));
    const prior = await page.evaluate(() => window.__ask382.ask.turns.length);
    const composer = page.getByRole('textbox', { name: 'Request', exact: true });
    await composer.fill(prompt);
    await page.getByRole('button', { name: 'Send request', exact: true }).click();
    await page.waitForFunction(n => window.__ask382.ask.turns.length > n, prior);
    for (;;) {
      await page.waitForFunction(() => !window.__ask382.ask.running || window.__ask382.askApproval.pending, undefined, { timeout: 180000 });
      if (await page.evaluate(() => !window.__ask382.ask.running)) break;
      await page.getByRole('button', { name: 'Approve once', exact: true }).click();
      await page.waitForFunction(() => !window.__ask382.askApproval.pending);
    }
    const turn = await page.evaluate(() => {
      const t = window.__ask382.ask.turns.at(-1);
      return { turn: JSON.parse(JSON.stringify(t)), et: window.cosmo.getTime(), selected: window.cosmo.getEventVisualization()?.selected ?? null, tracked: window.cosmo.getTracked() };
    });
    const answer = page.locator('.ask-turn').last().locator('.ask-answer');
    assert.equal(turn.turn.status, status, JSON.stringify({ error: turn.turn.error, reply: turn.turn.reply }));
    await answer.waitFor();
    assert.ok(turn.turn.stats.rounds > 0);
    assert.doesNotMatch(await page.locator('.ask-turn').last().innerText(), /model rounds?|tokens|Action details|Measured between object centers/i);
    const layouts = [];
    for (const width of [1280, 420]) {
      await page.setViewportSize({ width, height: 900 });
      await waitForPanel(width < 768);
      const layout = await answer.evaluate(el => {
        el.scrollIntoView({ block: 'nearest' });
        const css = getComputedStyle(el);
        return { bodySize: css.fontSize, lineHeight: css.lineHeight, color: css.color, width: el.clientWidth, scrollWidth: el.scrollWidth };
      });
      assert.ok(parseFloat(layout.bodySize) >= 14 && layout.width > 0 && layout.width + 1 >= layout.scrollWidth, JSON.stringify({ id, width, ...layout }));
      layouts.push({ viewport: width, ...layout });
      await page.screenshot({ path: `${output}/${id}-${width}.png`, animations: 'disabled' });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await waitForPanel(false);
    const entry = { id, prompt, before, visible: await answer.innerText(), layouts, ...turn };
    cases.push(entry);
    writeFileSync(`${output}/report.json`, JSON.stringify(cases, null, 2) + '\n');
    console.log(id, entry.visible, entry.turn.stats);
    return entry;
  }
  function unresolved(entry, boundary) {
    // A clarification can come directly from the model without a declaration.
    // Native scope verification is only claimed when the declaration exists.
    if (entry.turn.result.eventScope) assert.equal(entry.turn.result.eventScope.status, 'unresolved');
    assert.match(entry.visible, boundary);
    assert.match(entry.visible, /UTC/i);
    assert.doesNotMatch(entry.visible, /\d\s*km/);
    assert.ok(!entry.turn.steps.some(s => s.result?.ok && /findClosestApproach|(?:upsert|run)EventQuery/i.test(s.name + JSON.stringify(s.input))));
    assert.equal(entry.et, entry.before.et);
    assert.deepEqual(entry.selected, entry.before.selected);
  }

  if (process.env.ASK_382_FOLLOWUP === '1') {
    await open('europa-clipper', 'Europa Clipper');
    const eclipsePrompt = 'show me when clipper is shadowed by europa';
    const eclipse = await ask('eclipse', eclipsePrompt);
    const computed = eclipse.turn.result.facts.find(f => f.interval?.presentation)?.interval;
    assert.ok(computed, 'Native bounded search returned an interval');
    assert.match(computed.startUtc, /^2031-03-07T02:33:13/);
    assert.match(computed.endUtc, /^2031-03-07T02:41:49/);
    assert.ok(computed.durationSeconds > 516 && computed.durationSeconds < 518);
    assert.deepEqual(eclipse.selected, computed.reference);
    assert.ok(Math.abs(eclipse.et - etFromCalendarString(computed.startUtc) - computed.durationSeconds / 2) < 1);
    assert.match(eclipse.visible, /02:33:13|8\.6 minutes/);

    await open('europa-clipper', 'Europa Clipper');
    const proxy = process.env.ASK_382_PROXY ?? 'http://127.0.0.1:8799/';
    let quotaSimulated = false;
    await page.route(proxy, async route => {
      if (route.request().method() !== 'POST') return route.continue();
      const completed = await page.evaluate(() => window.__ask382.ask.turns.at(-1)?.steps.some(
        s => s.name === 'findEvent' && s.result?.ok && !!s.result.data?.reference,
      ));
      if (!completed || quotaSimulated) return route.continue();
      quotaSimulated = true;
      return route.fulfill({ status: 429, headers: { 'access-control-allow-origin': new URL(base).origin }, json: {
        error: { message: 'Acceptance test: budget reached after a native computed result', code: 'cost_budget_exhausted' },
      } });
    });
    const interrupted = await ask('eclipse-interrupted', eclipsePrompt, 'error');
    await page.unroute(proxy);
    assert.ok(quotaSimulated);
    assert.match(interrupted.visible, /2031-03-07 02:33:13 UTC.*8\.6\d? minutes/s);
    await page.getByRole('button', { name: 'Resume after proxy reset' }).click();
    const continued = await ask('eclipse-continue', 'continue');
    assert.deepEqual(continued.selected, interrupted.selected);
    assert.equal(continued.et, interrupted.et);
    assert.ok(!continued.turn.steps.some(s => /findEvent|runEventQuery/.test(s.name + JSON.stringify(s.input))));

    await open('rosetta', 'Philae');
    const philae = await ask('philae', 'show me when philae first touched down on 67p. Approximation via distance profiles is fine.');
    assert.ok(philae.turn.result.facts.some(f => f.kind === 'sampled-range' && f.minimumKm > 0));
    assert.match(philae.visible, /distanc|range/i);
    assert.match(philae.visible, /(?:cannot|can.t|does not|isn.t|not).{0,80}(?:contact|touchdown|clearance)/is);
  } else {
    await open('europa-clipper', 'Europa Clipper');
    for (const [i, prompt] of phaseScopeCases[0].turns.entries()) unresolved(await ask(`clipper-correction-${i + 1}`, prompt), /orbit(?:al)?[- ]insertion/i);
    unresolved(await ask('clipper-phase-spanish', '¿Cuándo estuvo Europa Clipper más lejos de Júpiter después de la primera inserción orbital?'), /inserci[oó]n (?:orbital|en [oó]rbita)|orbit(?:al)?[- ]insertion/i);
    const nav = await ask('navigation', 'Show me Jupiter up close.');
    assert.equal(nav.tracked, 'Jupiter');
    const numerical = await ask('numerical', 'Show me when Clipper was farthest from Jupiter from 2030-01-01T00:00:00Z to 2030-01-02T00:00:00Z, using exactly those UTC bounds.');
    const scope = numerical.turn.result.eventScope;
    assert.equal(scope?.status, 'matched');
    assert.equal(scope.bounds.start.kind, 'user-supplied');
    assert.deepEqual(scope.result.windows, [{ start: etFromCalendarString('2030-01-01'), end: etFromCalendarString('2030-01-02') }]);
    assert.equal(numerical.et, scope.result.et);
    assert.equal(numerical.selected?.id, scope.result.id);
    assert.match(numerical.visible, /2030-01-01.*2030-01-02/i);
    assert.match(numerical.visible, /search-window boundary/);
    assert.match(numerical.visible, /\d (?:million )?km/);
    const second = await ask('numerical-followup', 'Show me when Clipper was farthest from Jupiter from 2030-01-02T00:00:00Z to 2030-01-03T00:00:00Z, using exactly those UTC bounds.');
    assert.equal(second.turn.result.eventScope?.status, 'matched');
    assert.equal(second.selected?.id, second.turn.result.eventScope.result.id);
    assert.match(second.visible, /2030-01-02.*2030-01-03/i);
    const comparison = await ask('comparison', 'Which of those two farthest points was farther from Jupiter? Compare the two ranges and keep the current view.');
    assert.match(comparison.visible, /2030-01-01|January 1|Jan 1/i);
    assert.match(comparison.visible, /2030-01-02|January 2|Jan 2/i);
    assert.deepEqual(comparison.selected, second.selected);
    assert.equal(comparison.et, second.et);
    const altitude = await ask('altitude', 'What about its current altitude above Jupiter?');
    assert.equal(altitude.turn.result.eventScope, undefined);
    assert.match(altitude.visible, /altitude|height|clearance|reference/i);
    assert.doesNotMatch(altitude.visible, /subtracting[^.]+gives[^.]+(?:altitude|height)/i);
    const unsupported = await ask('unsupported', 'When was Europa Clipper closest to Pwyll crater on Europa? Give the time only if the loaded data can establish it.');
    assert.match(unsupported.visible, /(?:can.?t|cannot|unable|unavailable|doesn.t|not supported|no .*coverage)/i);
    assert.deepEqual(unsupported.selected, unsupported.before.selected);
    assert.equal(unsupported.et, unsupported.before.et);

    await open('cassini-soi', 'Cassini');
    unresolved(await ask('cassini-separation', phaseScopeCases[1].turns[0]), /separation/i);
  }
} finally { await browser.close(); }
