/**
 * Reaching the viewer's tools by name in a browser check (#341).
 *
 * A tool may be pinned to the rail, inside a category's flyout, or in the
 * phone's Tools sheet, and pins are the user's to change, so a script names the
 * tool and this finds it. Playwright locators pierce the embed's shadow root,
 * so the same calls work in a host page.
 */
const CATEGORY = {
  Bodies: 'Explore', Navigate: 'Explore', Camera: 'Explore', 'Body info': 'Explore',
  Events: 'Analyze', Geometry: 'Analyze', 'Probe point': 'Analyze', 'Timeline profile': 'Analyze',
  Observations: 'Observe', 'Instrument view': 'Observe',
  'Surface layers': 'Surface', 'Surface planner': 'Surface',
  'Copy view link': 'Views', 'Saved views': 'Views',
  'Ask Cosmolabe': 'More', Script: 'More', Diagnostics: 'More', 'Keyboard shortcuts': 'More',
};

/** The rail, or the phone's bar. */
export const toolNav = (page) => page.getByRole('navigation', { name: 'Tools', exact: true });

/** Wait for the workspace's tools to be on screen. */
export const toolsReady = (page) => toolNav(page).waitFor();

/** Open whatever lists `label` and return its container and its row. */
export async function findTool(page, label) {
  const sheetButton = toolNav(page).getByRole('button', { name: 'Tools', exact: true });
  if (await sheetButton.count()) {
    const sheet = page.getByRole('dialog', { name: 'All tools', exact: true });
    if (!(await sheet.count())) await sheetButton.click();
    await sheet.waitFor();
    return { list: sheet, row: sheet.locator('[data-tool-row]').and(sheet.getByRole('button', { name: label, exact: true })) };
  }
  const category = CATEGORY[label];
  if (!category) throw new Error(`No category for the tool "${label}"`);
  const flyout = page.getByRole('dialog', { name: category, exact: true });
  if (!(await flyout.count())) await toolNav(page).getByRole('button', { name: category, exact: true }).click();
  await flyout.waitFor();
  return { list: flyout, row: flyout.locator('[data-tool-row]').and(flyout.getByRole('button', { name: label, exact: true })) };
}

/** Open, restore or raise a tool. Never closes it. */
export async function showTool(page, label) {
  const { list, row } = await findTool(page, label);
  await row.click();
  await list.waitFor({ state: 'hidden' });
}

/** What a press on a pinned tool does: opens it, or puts it away when it is showing. */
export async function toggleTool(page, label) {
  const pinned = toolNav(page).getByRole('button', { name: label, exact: true });
  if (await pinned.count()) { await pinned.click(); return; }
  const { list, row } = await findTool(page, label);
  if ((await row.getAttribute('data-state')) !== 'showing') await row.click();
  else {
    await list.getByRole('button', { name: `Close ${label}`, exact: true }).click();
    await page.keyboard.press('Escape');
  }
  await list.waitFor({ state: 'hidden' });
}
