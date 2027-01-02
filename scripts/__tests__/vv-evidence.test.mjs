// Documentation consistency checks for docs/verification-and-validation.md. They
// measure nothing and cannot show that a result is still valid: its links
// resolve, every entry says what it must, the exact source lines that its claims
// rest on (`<!-- pin: path | text -->`) are still there, and the live data builds
// it names are the registry's. A failing pin means "read that source again", not
// "edit the pin until green".
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PAGE = 'docs/verification-and-validation.md';
const page = readFileSync(join(ROOT, PAGE), 'utf8');

const FIELDS = ['Class', 'Compared with', 'Coverage', 'Result', 'Allowed', 'Reproduce', 'Limits'];

/** GitHub's heading anchor: lower case, punctuation dropped, spaces to hyphens. */
const slug = (heading) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
const anchors = (markdown) => new Set([...markdown.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => slug(m[1])));

/** Relative links in `markdown` that point at nothing, seen from `file`. */
function brokenLinks(file, markdown) {
  return [...markdown.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1])
    .filter((target) => !/^[a-z]+:/i.test(target))
    .filter((target) => {
      const [path, anchor] = target.split('#');
      const at = path ? resolve(ROOT, dirname(file), path) : join(ROOT, file);
      if (!existsSync(at)) return true;
      return !!anchor && !anchors(path ? readFileSync(at, 'utf8') : markdown).has(anchor);
    });
}

/** Every `###` section except the "Also recorded" tables is an entry: `### S1. Title`. */
function entries(markdown) {
  return markdown.split(/^(?=#{2,3} )/m).filter((part) => /^### (?!Also recorded: )/.test(part))
    .map((part) => ({ id: /^### ([A-Z]\d+)\. /.exec(part)?.[1] ?? part.split('\n')[0], text: part }));
}

/** Rows of the "Also recorded" tables: check, class, result, source. */
function rows(markdown) {
  return markdown.split(/^(?=#{2,3} )/m).filter((part) => part.startsWith('### Also recorded: '))
    .flatMap((part) => part.split('\n').filter((line) => line.startsWith('| ')).slice(2))
    .map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()));
}

const pinnedPaths = (markdown) => new Set([...markdown.matchAll(/^<!-- pin: (\S+) \|/gm)].map((m) => m[1]));

function rowProblems([check, cls = '', result = '', source = ''], pinned) {
  const problems = [];
  if (!/^[EAPI](: .+)?$/.test(cls)) problems.push('class is not E, A, P or I');
  if (/^P$/.test(cls)) problems.push('class P without its shared inputs');
  if (!result) problems.push('no result');
  const link = /\]\(([^)#]+)/.exec(source)?.[1];
  if (!link) problems.push('no source');
  else if (!pinned.has(join(dirname(PAGE), link))) problems.push(`nothing is pinned in ${link}`);
  return problems.map((problem) => `${check}: ${problem}`);
}

function entryProblems({ id, text }) {
  const problems = FIELDS.filter((f) => !new RegExp(`^- \\*\\*${f}:\\*\\* \\S`, 'm').test(text)).map((f) => `${id}: no "${f}"`);
  const cls = /- \*\*Class:\*\* ([EAPI])\b/.exec(text)?.[1];
  if (!cls) problems.push(`${id}: class is not E, A, P or I`);
  if (cls === 'P' && !text.includes('Shared inputs: ')) problems.push(`${id}: class P without "Shared inputs:"`);
  return problems;
}

/** Pins whose text is no longer in the file they name. Line breaks do not count. */
function stalePins(markdown) {
  const flat = (s) => s.replace(/\s+/g, ' ');
  return [...markdown.matchAll(/^<!-- pin: (\S+) \| (.+?) -->$/gm)].filter(([, path, text]) => {
    const at = join(ROOT, path);
    return !existsSync(at) || !flat(readFileSync(at, 'utf8')).includes(flat(text));
  }).map(([, path, text]) => `${path}: ${text}`);
}

/** `<!-- build: dataset | live X | measured Y -->`, with the section that holds it. */
function builds(markdown) {
  return markdown.split(/^(?=#{2,3} )/m).flatMap((text) =>
    [...text.matchAll(/^<!-- build: (\S+) \| live (\S+) \| measured (\S+) -->$/gm)].map(([, dataset, live, measured]) => ({ dataset, live, measured, text })));
}

/** Each streamed mission's live build against its own registry entry, never against another dataset's. */
function buildProblems(markdown, datasets) {
  const marked = new Map(builds(markdown).map((b) => [b.dataset, b]));
  const problems = [...marked.keys()].filter((id) => !datasets[id]).map((id) => `${id}: not in the registry`);
  for (const [id, { build }] of Object.entries(datasets)) {
    if (!id.startsWith('streamed-kernels/') || !build) continue;
    const b = marked.get(id);
    if (!b) problems.push(`${id}: no build comment`);
    else if (b.live !== build) problems.push(`${id}: the registry has ${build}, the page says ${b.live}`);
    else if (![b.live, b.measured].every((name) => b.text.includes(`\`${name}\``))) problems.push(`${id}: its section must name both ${b.live} and ${b.measured}`);
  }
  return problems;
}

/** Vitest name filters in the `npx vitest run` commands. */
const reproduceFilters = (markdown) => [...markdown.matchAll(/`npx vitest run ([^`]+)`/g)]
  .flatMap((m) => m[1].split(' ').filter((arg, i, all) => !arg.startsWith('--') && all[i - 1] !== '--config'));

describe('verification and validation page', () => {
  it('has only links that resolve', () => {
    expect(brokenLinks(PAGE, page)).toEqual([]);
  });

  it('gives every entry its class, evidence and limits, under a unique ID', () => {
    const all = entries(page);
    expect(all.length).toBeGreaterThanOrEqual(14);
    expect(new Set(all.map((e) => e.id)).size).toBe(all.length);
    expect(all.flatMap(entryProblems)).toEqual([]);
  });

  it('rests on source text that has not changed', () => {
    // A malformed pin would otherwise check nothing.
    expect(page.match(/^<!-- pin:/gm).length).toBe([...page.matchAll(/^<!-- pin: \S+ \| .+? -->$/gm)].length);
    expect(stalePins(page), `Read these sources again, then update ${PAGE}`).toEqual([]);
  });

  it('names the live build of every streamed mission, and the build that was measured', () => {
    expect(page.match(/^<!-- build:/gm).length).toBe(builds(page).length);
    const { datasets } = JSON.parse(readFileSync(join(ROOT, 'scripts/data-hosting/datasets.json'), 'utf8'));
    expect(buildProblems(page, datasets), `See "After a data release" in ${PAGE}`).toEqual([]);
  });

  it('pins the test behind every command', () => {
    let commands = 0;
    for (const { id, text } of entries(page)) {
      for (const filter of reproduceFilters(text)) {
        commands++;
        expect([...pinnedPaths(text)].some((path) => path.includes('.test.') && path.includes(filter)), `${id}: no pinned test matches "${filter}"`).toBe(true);
      }
    }
    expect(commands).toBeGreaterThanOrEqual(12);
  });

  it('gives every table row a class, a result and a pinned source', () => {
    const all = rows(page);
    expect(all.length).toBeGreaterThanOrEqual(20);
    expect(all.flatMap((row) => rowProblems(row, pinnedPaths(page)))).toEqual([]);
  });

  it('describes the star catalog that ships', () => {
    const hash = createHash('sha256').update(readFileSync(join(ROOT, 'packages/three/src/data/stars.bin'))).digest('hex');
    expect(page).toContain(`\`${hash.slice(0, 12)}\``);
  });

  it.each(['README.md', 'CAPABILITIES.md', 'docs/viewer-overview.md', 'apps/viewer/src/components/HomeScreen.svelte'])(
    'is linked from %s', (file) => {
      expect(readFileSync(join(ROOT, file), 'utf8')).toContain('verification-and-validation.md');
    });

  it('notices a changed build, a build that belongs to another dataset and an unnamed one', () => {
    const datasets = { 'streamed-kernels/a': { build: 'a-2' }, 'streamed-kernels/b': { build: 'b-1' }, 'terrain/c': { build: 'c-1' } };
    const say = (a, b) => `### One\n\`a-1\` \`a-2\` \`b-1\`\n<!-- build: streamed-kernels/a | live ${a} | measured a-1 -->\n<!-- build: streamed-kernels/b | live ${b} | measured b-1 -->\n`;
    expect(buildProblems(say('a-2', 'b-1'), datasets)).toEqual([]);
    expect(buildProblems(say('b-1', 'a-2'), datasets)).toHaveLength(2);
    expect(buildProblems(say('a-2', 'b-1').replace('`a-1`', ''), datasets)).toHaveLength(1);
    expect(buildProblems('', datasets)).toHaveLength(2);
  });

  it('notices a broken link, a missing field, an unnamed shared input and a changed source', () => {
    expect(brokenLinks(PAGE, '[a](nowhere.md) [b](ci-tiers.md#no-such-heading) [c](ci-tiers.md) [d](https://example.com)'))
      .toEqual(['nowhere.md', 'ci-tiers.md#no-such-heading']);
    expect(entryProblems({ id: 'X1', text: '- **Class:** P.\n' })).toHaveLength(FIELDS.length);
    expect(entryProblems({ id: 'X2', text: FIELDS.map((f) => `- **${f}:** \n`).join('') })).toHaveLength(FIELDS.length + 1);
    expect(rowProblems(['a', 'P', '1 m', '[b](b.md)'], new Set())).toHaveLength(2);
    expect(stalePins('<!-- pin: docs/no-such-page.md | x -->\n<!-- pin: LICENSE | not in there -->')).toHaveLength(2);
  });
});
