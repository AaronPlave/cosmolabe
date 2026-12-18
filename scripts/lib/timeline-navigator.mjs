/**
 * Browser-script helpers for the timeline navigator (#344). Choosing a record,
 * Previous/Next and clicking a mark only select; Seek and the "and seek"
 * buttons move the clock.
 */
export const timelineNavigator = page => page.getByRole('toolbar', { name: 'Timeline navigator', exact: true });

/** Points the navigator at the first track whose noun is `noun`, e.g. "exposure". */
export async function navigateTrack(page, noun) {
  const nav = timelineNavigator(page);
  const previous = nav.getByRole('button', { name: `Previous ${noun}`, exact: true });
  const select = nav.getByRole('combobox', { name: 'Track to navigate', exact: true });
  if (await previous.count() || !await select.count()) return nav;
  for (const value of await select.evaluate(node => [...node.options].map(o => o.value))) {
    await select.selectOption(value);
    if (await previous.count()) return nav;
  }
  throw new Error(`No navigator track of ${noun} records`);
}

/** Opens the navigator's record chooser. */
export async function openRecordChooser(page) {
  await timelineNavigator(page).locator('.nav-record').click();
  const menu = page.getByRole('dialog', { name: /^Choose / });
  await menu.waitFor();
  return menu;
}
