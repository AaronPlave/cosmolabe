/** The pull-request side: work type, implementation issue and matrix. */
import { digest } from './baseline.mjs';
import { ambiguousSections, cleanBody, fields, isBlank, oneLine, scanLines, sections, table } from './markdown.mjs';

export const RESULTS = ['pass', 'fail', 'pending', 'n/a', 'deferred', 'post-merge'];
export const SCIENCE_EVIDENCE = ['observational', 'analytic', 'reference implementation', 'regression'];
export const OTHER_EVIDENCE = ['demonstration', 'inspection'];
const COLUMNS = ['criterion', 'environment', 'evidence type', 'evidence', 'result'];

/** The sections that the check reads, with every spelling that a reader would take for one. */
const CONTRACT = {
  'Work type': ['work type'],
  Acceptance: ['acceptance', 'acceptance criteria', 'acceptance matrix'],
  'Test plan': ['test plan'],
  'Screenshots / clips': ['screenshots / clips', 'screenshots/clips', 'screenshots', 'clips'],
};

const CLOSING = String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)`;

/** The text of a PR body that GitHub renders outside code. */
const prose = (body) => scanLines(cleanBody(body)).filter(({ code }) => !code)
  .map(({ line }) => line.replace(/(`+)(?!`).*?(?<!`)\1(?!`)/g, '')).join('\n');

/** Issues that a PR body, or a commit message as plain text, closes on merge. */
export function closingReferences(text, repository, { markdown = true } = {}) {
  const visible = markdown ? prose(text) : String(text ?? '');
  const escaped = repository.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`${CLOSING}:?\\s+(?:${escaped}|https://github\\.com/${escaped}/issues/)?#?(\\d+)\\b`, 'gi');
  return [...new Set([...visible.matchAll(pattern)]
    .filter(([whole]) => /#|\/issues\//.test(whole)).map((match) => Number(match[1])))];
}

export const isCovered = (pr, firstPr) => (firstPr !== null && pr.number >= firstPr)
  || sections(cleanBody(pr.body)).has('work type');

export function parsePullRequest(body) {
  const text = cleanBody(body);
  const found = sections(text);
  const work = fields(found.get('work type') ?? '', ['Type', 'Reason', 'Implementation issue']);
  const type = oneLine(work.get('Type')).toLowerCase().replace(/[*_`.]/g, '');
  const link = oneLine(work.get('Implementation issue'));
  const issue = link.match(/^(closes|refs) #([1-9]\d*)\.?$/i);
  const parsed = table(found.get('acceptance') ?? '');
  const missingColumns = COLUMNS.filter((name) => !parsed?.header.includes(name));
  const rows = missingColumns.length ? [] : parsed.rows.map((row) => ({
    id: row.criterion.match(/^\W*(A[1-9]\d*)\b/)?.[1] ?? null,
    label: oneLine(row.criterion),
    environment: oneLine(row.environment),
    types: row['evidence type'].split(/[,;/+]/).map((name) => oneLine(name).toLowerCase()).filter(Boolean),
    evidence: oneLine(row.evidence),
    result: oneLine(row.result).toLowerCase().replace(/[*_`.]/g, '').replace(/^na$/, 'n/a'),
  }));
  return {
    type: ['lightweight', 'significant'].includes(type) ? type : null,
    reason: isBlank(work.get('Reason')) ? null : oneLine(work.get('Reason')),
    issue: issue ? Number(issue[2]) : null,
    closes: issue?.[1].toLowerCase() === 'closes',
    ambiguous: ambiguousSections(text, CONTRACT),
    hasMatrix: Boolean(parsed), missingColumns, rows,
    testPlan: isBlank(found.get('test plan')) ? null : found.get('test plan'),
    captures: found.get('screenshots / clips') ?? found.get('screenshots') ?? '',
    // Everything in these sections is evidence, the text around the table included.
    evidence: ['work type', 'acceptance', 'test plan', 'screenshots / clips', 'screenshots'].map((name) => oneLine(found.get(name))),
  };
}

/**
 * What a reviewer signs: this head, the agreed baseline, the evidence shown for
 * it, and the issues that merging closes. Changing any of them gives a new
 * value, so an old verdict stops counting. The summary and notes are left out.
 */
export const reviewTarget = ({ head, baseline, work, closing }) => digest([
  head, baseline?.digest ?? null, work.type, work.reason, work.issue, work.closes, work.evidence, closing,
]);
