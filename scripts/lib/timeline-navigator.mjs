/**
 * Browser-script helpers for the timeline navigator (#344). The navigator bar
 * exists only while the timeline is expanded and a track is focused (a row
 * label pressed, or a mark clicked); `[` / `]` with focus in the dock step the
 * focused track, or with none focused the nearest record on any shown track. Choosing a record, Previous/Next and
 * clicking a mark select the record and move the clock to it (an exposure's
 * acquisition epoch, an activity's, interval's or event's start).
 */
export const timelineNavigator = page => page.getByRole('toolbar', { name: 'Timeline navigator', exact: true });

/** Expands the timeline and focuses a track when the navigator bar is not shown. */
export async function showTimelineNavigator(page) {
  const nav = timelineNavigator(page);
  if (await nav.count()) return nav;
  const expand = page.getByRole('button', { name: 'Expand timeline', exact: true });
  if (await expand.count()) await expand.first().click();
  if (!await nav.count()) {
    // No track is focused: press the first track's row label.
    await page.locator('.tl-label-main[aria-pressed="false"]').first().click();
  }
  await nav.waitFor();
  return nav;
}

/**
 * Fits the timeline window to every loaded observation, padded 8% a side: what
 * the transport's former "{N} exposures" chip did before expanding.
 */
export async function fitTimelineToObservations(page) {
  return page.evaluate(() => {
    const rows = window.cosmo.listObservations();
    if (!rows.length) return false;
    const start = Math.min(...rows.map(r => r.startEt)), end = Math.max(...rows.map(r => r.endEt));
    const pad = Math.max((end - start) * 0.08, 60);
    return window.cosmo.setTimelineWindow({ kind: 'et', et: start - pad }, { kind: 'et', et: end + pad });
  });
}

/** Points the navigator at the first track whose noun is `noun`, e.g. "exposure". */
export async function navigateTrack(page, noun) {
  const nav = await showTimelineNavigator(page);
  const previous = nav.getByRole('button', { name: `Previous ${noun}`, exact: true });
  const select = nav.getByRole('combobox', { name: 'Track to navigate', exact: true });
  if (await previous.count() || !await select.count()) return nav;
  for (const value of await select.evaluate(node => [...node.options].map(o => o.value))) {
    await select.selectOption(value);
    if (await previous.count()) return nav;
  }
  throw new Error(`No navigator track of ${noun} records`);
}

/** Opens the navigator's record chooser; choosing in it selects and seeks. */
export async function openRecordChooser(page) {
  await (await showTimelineNavigator(page)).locator('.nav-record').click();
  const menu = page.getByRole('dialog', { name: /^Choose / });
  await menu.waitFor();
  return menu;
}
