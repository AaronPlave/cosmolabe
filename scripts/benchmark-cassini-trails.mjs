#!/usr/bin/env node
// Run against the local Vite viewer with the Cassini kernel caches populated.
// Usage: node scripts/benchmark-cassini-trails.mjs [viewer-url] [screenshot.png]
import { chromium } from 'playwright';

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_EXECUTABLE,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'],
});
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 670 } });
  await page.routeWebSocket('**', (socket) => socket.close());
  page.on('pageerror', (error) => console.error(error.message));
  const url = new URL(process.argv[2] ?? 'http://localhost:5173/');
  url.searchParams.set('catalog', 'test-catalogs/cassini-mission');
  const open = performance.now();
  await page.goto(url.href, { waitUntil: 'commit' });
  await page.waitForFunction(() => window.kernelStreaming && window.renderer, null, { timeout: 180_000, polling: 200 });
  console.log(JSON.stringify({ startupMs: performance.now() - open,
    startup: await page.evaluate(() => window.kernelStreaming.stats) }));

  const run = (days) => page.evaluate(async (overrideDays) => {
    const renderer = window.renderer;
    const stream = window.kernelStreaming;
    const clock = renderer.timeController;
    const api = window.cosmo;
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    api.setPlaying(false);
    const records = [];
    // renderFrame wall time includes renderer CPU and WebGL submission.
    // It excludes asynchronous GPU execution and can include a trail rebake.
    const frames = [];
    const renderFrame = renderer.renderFrame.bind(renderer);
    renderer.renderFrame = (...args) => {
      const start = performance.now();
      try { return renderFrame(...args); }
      finally { frames.push(performance.now() - start); }
    };
    const summarize = (values) => {
      const sorted = [...values].sort((a, b) => a - b);
      return { n: sorted.length, median: sorted[Math.floor(sorted.length / 2)] ?? null,
        worst: sorted.at(-1) ?? null, over50ms: sorted.filter((x) => x > 50).length };
    };
    const measure = async (name, task) => {
      const offset = Object.fromEntries(Object.entries(stream.timings).map(([key, values]) => [key, values.length]));
      const stats = { ...stream.stats };
      const samples = { ...renderer.streamedTrajectoryTiming };
      const frameIndex = frames.length;
      const initialEt = clock.et;
      const start = performance.now();
      await task();
      const elapsed = performance.now() - start;
      const time = Object.fromEntries(Object.entries(stream.timings)
        .map(([key, values]) => [key, summarize(values.slice(offset[key]))]));
      records.push({ name, elapsed, time, frame: summarize(frames.slice(frameIndex)),
        sampleMs: renderer.streamedTrajectoryTiming.sampleMs - samples.sampleMs,
        reusedSamples: renderer.streamedTrajectoryTiming.hits - samples.hits,
        exactQueries: renderer.streamedTrajectoryTiming.misses - samples.misses,
        fetches: stream.stats.fetches - stats.fetches, furnishes: stream.stats.furnishes - stats.furnishes,
        sceneDays: (clock.et - initialEt) / 86400 });
    };
    try {
      if (overrideDays) await measure('paused override', async () => {
        api.select('Cassini');
        renderer.setTrajectoryOverviewVisible('Cassini', false);
        const seconds = overrideDays * 86400;
        renderer.setTrajectoryDurations('Cassini', { past: seconds, future: seconds });
        stream.setTrailOverride([seconds, seconds]);
        if (!renderer.trajectoryDurations('Cassini')?.overridden) throw new Error('Trajectory override was not applied');
        await wait(12_000);
      });
      for (const sign of [1, -1]) await measure(sign > 0 ? 'forward' : 'reverse', async () => {
        clock.setRate(sign * (overrideDays ? 25 : 4) * 86400);
        api.setPlaying(true);
        await wait(7000);
        api.setPlaying(false);
      });
      await measure('distant seek', async () => {
        const epoch = renderer.universe.spiceInstance.str2et(overrideDays ? '2004-07-01T02:48:00Z' : '2005-02-15T06:57:53Z');
        clock.setTime(epoch);
        for (let i = 0; i < 200 && (clock.et !== epoch || stream.residency.readiness(epoch).status !== 'ready'); i++) await wait(200);
        if (clock.et !== epoch) throw new Error('Position seek timed out');
      });
      return { overrideDays, records, duration: renderer.trajectoryDurations('Cassini') };
    } finally {
      renderer.renderFrame = renderFrame;
    }
  }, days);
  console.log(JSON.stringify(await run(0)));
  console.log(JSON.stringify(await run(200)));
  if (process.argv[3]) await page.screenshot({ path: process.argv[3], timeout: 60_000 });
} finally {
  await browser.close();
}
