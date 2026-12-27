/** The issue side: assessment, acceptance criteria and their digest. */
import { createHash } from 'node:crypto';
import { parseIssueRelationships } from '../ingest-issue-relationships.mjs';
import { ambiguousSections, bullets, cleanBody, fields, isBlank, notApplicable, oneLine, sections } from './markdown.mjs';

export const DIMENSIONS = ['Product', 'Scientific validity', 'Architecture', 'UX',
  'Performance and resources', 'Compatibility', 'Validation'];
export const SCIENCE_FIELDS = ['Frames', 'Epochs and conventions', 'Sources', 'Tolerances',
  'Coverage and conflicts', 'Supported claim'];

const REQUIRED = ['outcome', 'current state', 'scope', 'acceptance', 'non-goals', 'assessment'];
const ALIASES = { goal: 'outcome', 'acceptance criteria': 'acceptance', 'non goals': 'non-goals' };
const POST_MERGE = /\(post-merge\)/i;
const MAY_BE_NA = /\(may be n\/a\b[^)]*\)/i;

export const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

/** Whether an issue has opted into the assessed route at all. */
export const hasAssessment = (issue) => sections(cleanBody(issue?.body)).has('assessment');

function parseCriteria(text, problem) {
  const items = bullets(text).map((item) => oneLine(item.replace(/^\[[ xX]\]\s*/, ''))).filter(Boolean);
  const explicit = items.map((item) => item.match(/^\*{0,2}(A[1-9]\d*)\*{0,2}[:.)]\*{0,2}\s+(.+)$/));
  if (explicit.some(Boolean) && !explicit.every(Boolean)) {
    problem('criteria', 'Some acceptance criteria have an `A1:` style ID and some do not. Give every criterion an ID, or none.');
  }
  const criteria = items.map((item, i) => {
    const [id, content] = explicit[i] ? [explicit[i][1], explicit[i][2]] : [`A${i + 1}`, item];
    return { id, text: content, postMerge: POST_MERGE.test(content), mayBeNa: MAY_BE_NA.test(content) };
  });
  if (!criteria.length) problem('criteria', 'The Acceptance section has no list of criteria.');
  if (new Set(criteria.map(({ id }) => id)).size !== criteria.length) problem('criteria', 'Two acceptance criteria share an ID.');
  return criteria;
}

/**
 * Read an implementation issue. `problems` holds what is missing or malformed.
 * The digest covers everything a maintainer agrees to: outcome, scope,
 * criteria, non-goals, assessment and scientific basis. It leaves out ticked
 * boxes, whitespace, current state and relationships, which can change without
 * changing the agreement.
 */
export function parseBaseline(issue) {
  const problems = [];
  const problem = (code, message) => problems.push({ code: `baseline.${code}`, message });
  const text = cleanBody(issue.body);
  const found = sections(text);
  for (const [alias, name] of Object.entries(ALIASES)) {
    if (found.has(alias) && !found.has(name)) found.set(name, found.get(alias));
  }
  const spellings = Object.fromEntries([...REQUIRED, 'scientific basis']
    .map((name) => [name, [name, ...Object.keys(ALIASES).filter((alias) => ALIASES[alias] === name)]]));
  for (const name of ambiguousSections(text, spellings)) {
    problem('sections', `The issue has more than one \`${name}\` section, so it is unclear which one is agreed. Merge them.`);
  }
  for (const name of REQUIRED) {
    if (isBlank(found.get(name))) problem('sections', `The issue has no \`## ${name}\` section, or it is empty.`);
  }

  try {
    parseIssueRelationships(issue.body, issue.number);
  } catch (error) {
    problem('relationships', `Issue relationships: ${error.message}.`);
  }

  const criteria = parseCriteria(found.get('acceptance') ?? '', problem);
  const assessment = fields(found.get('assessment') ?? '', [...DIMENSIONS, 'Direction approval', 'Open decisions']);
  const applicable = {};
  const assessed = !isBlank(found.get('assessment'));
  for (const name of DIMENSIONS) {
    const value = assessment.get(name);
    const na = notApplicable(value);
    applicable[name] = !na;
    if (!assessed) continue;
    if (isBlank(value)) problem('assessment', `Assessment: \`${name}\` is missing or empty.`);
    else if (na && !na.justified) problem('assessment', `Assessment: \`${name}\` is N/A without a reason.`);
    else if (na && name === 'Validation') problem('assessment', 'Assessment: `Validation` cannot be N/A.');
  }

  const direction = oneLine(assessment.get('Direction approval'));
  const notRequired = direction.match(/^not required\b[\s:;,.–—-]*(.*)$/i);
  const directionRequired = !notRequired;
  if (!assessed) {
    // Already reported as a missing section.
  } else if (!notRequired && !/^required\b/i.test(direction)) {
    problem('direction', 'Assessment: `Direction approval` must be `Required` or `Not required: <reason>`.');
  } else if (notRequired && (notRequired[1].length < 10 || isBlank(notRequired[1]))) {
    problem('direction', 'Assessment: `Direction approval` is not required, but no reason is given.');
  }
  const decisions = oneLine(assessment.get('Open decisions')).replace(/\.$/, '');
  if (assessed && !/^none$/i.test(decisions)) {
    problem('decisions', decisions
      ? 'Assessment: there are still open decisions. Settle them, then write `Open decisions: None`.'
      : 'Assessment: `Open decisions` is missing. Write `None` when nothing is open.');
  }

  if (assessed && applicable['Scientific validity']) {
    const basis = fields(found.get('scientific basis') ?? '', SCIENCE_FIELDS);
    for (const name of SCIENCE_FIELDS) {
      const na = notApplicable(basis.get(name));
      if (isBlank(basis.get(name)) || (na && !na.justified)) {
        problem('science', `Scientific basis: \`${name}\` is missing, or N/A without a reason.`);
      }
    }
  }

  // Whole sections, so that text around the parsed parts cannot change unseen.
  const agreed = ['outcome', 'scope', 'acceptance', 'non-goals', 'assessment', 'scientific basis']
    .map((name) => oneLine((found.get(name) ?? '').replace(/^(\s*(?:[-*+]|\d+[.)])\s+)\[[xX]\]/gm, '$1[ ]')));
  return {
    number: issue.number, criteria, applicable, directionRequired, problems,
    digest: digest(agreed),
  };
}
