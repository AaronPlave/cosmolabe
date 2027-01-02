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
  // Expanded, the rail lists every tool itself.
  if (await toolNav(page).getByRole('button', { name: 'Collapse the tool rail' }).count()) {
    const nav = toolNav(page);
    const group = CATEGORY[label] && nav.getByRole('button', { name: CATEGORY[label], exact: true });
    if (group && await group.getAttribute('aria-expanded') === 'false') await group.click();
    // In its group: a pinned tool has a second row, among the pins.
    const within = group ? nav.getByRole('group', { name: `${CATEGORY[label]} tools`, exact: true }) : nav;
    return { list: nav, row: within.locator('[data-tool-row]').and(within.getByRole('button', { name: label, exact: true })) };
  }
  const category = CATEGORY[label];
  if (!category) throw new Error(`No category for the tool "${label}"`);
  // Not one that is fading out, which is no longer there to use.
  const flyout = page.locator('[data-flyout]:not([inert])').and(page.getByRole('dialog', { name: category, exact: true }));
  if (!(await flyout.count())) await toolNav(page).getByRole('button', { name: category, exact: true }).click();
  await flyout.waitFor();
  return { list: flyout, row: flyout.locator('[data-tool-row]').and(flyout.getByRole('button', { name: label, exact: true })) };
}

/**
 * Open, restore or raise a tool. Never closes it. A tool's own row closes it when it
 * is showing, so one that is comes to the front from the list of open tools.
 */
export async function showTool(page, label) {
  const { list, row } = await findTool(page, label);
  if (await list.getAttribute('aria-label') !== 'All tools' && await row.getAttribute('data-state') === 'showing') {
    const open = page.locator('[data-flyout="open"]:not([inert])');
    await toolNav(page).getByRole('button', { name: 'Open tools', exact: true }).click();
    await open.locator('[data-tool-row]').and(open.getByRole('button', { name: label, exact: true })).click();
    await page.locator('[data-flyout]').waitFor({ state: 'detached' });
    return;
  }
  // Asked first: once it has closed there is nothing to ask. The expanded rail stays.
  const closes = await list.getAttribute('role') === 'dialog';
  await row.click();
  if (closes) await list.waitFor({ state: 'hidden' });
}

/**
 * Press a tool's own button: it opens the tool, or puts it away when it is
 * showing, which closes it on a desktop and minimizes it on a phone. A tool has
 * one while it is pinned (the phone's last button is the tool last used). Any
 * other is opened and closed by its row.
 */
export async function toggleTool(page, label) {
  const own = toolNav(page).locator('[data-state]:not([data-tool-row])').and(toolNav(page).getByRole('button', { name: label, exact: true }));
  if (await own.count()) { await own.first().click(); return; }
  const { list, row } = await findTool(page, label);
  if (await row.getAttribute('data-state') !== 'showing') { await showTool(page, label); return; }
  // A phone's sheet hands a tool back rather than closing it, from its list of what is open.
  if (await list.getAttribute('aria-label') === 'All tools') await list.getByRole('button', { name: `Close ${label}`, exact: true }).click();
  else await row.click();
  if (await list.getAttribute('role') !== 'dialog') return;
  await page.keyboard.press('Escape');
  await list.waitFor({ state: 'hidden' });
}

/**
 * Whether the panel with this title is there for someone to use: its header and its
 * contents are on screen, nothing covers them, and a screen reader can find its
 * heading. A registry or an element count says neither.
 */
export function panelSeen(page, title) {
  return page.locator('section.instrument', { has: page.locator(`h2[title="${title}"]`) }).evaluateAll((all) => all.map((section) => {
    const onTop = (el) => {
      const r = el?.getBoundingClientRect();
      if (!r?.width || !r.height) return false;
      const x = r.left + Math.min(r.width / 2, 60), y = r.top + Math.min(r.height / 2, 20);
      return x >= 0 && y >= 0 && x < innerWidth && y < innerHeight && section.contains(section.getRootNode().elementFromPoint(x, y));
    };
    const body = section.querySelector('.instrument-body');
    return {
      header: onTop(section.querySelector('header')),
      body: body.hidden ? 'minimized' : onTop(body) && body.innerText.trim().length + body.querySelectorAll('input, select, canvas, button').length > 0,
      heading: !section.querySelector('h2').closest('[hidden], [inert], [aria-hidden="true"]') && section.querySelector('h2').textContent.trim() !== '',
    };
  }));
}
