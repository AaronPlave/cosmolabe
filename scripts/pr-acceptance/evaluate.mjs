/**
 * The gate's decision, as a pure function of facts read from GitHub.
 *
 * It checks structure, linkage, freshness and who attested what. It does not
 * judge whether evidence is right: that is what the reviewer signs for.
 */
import { hasAssessment, parseBaseline } from './baseline.mjs';
import { implementers, readAttestations, unattributed } from './attestations.mjs';
import { evaluateCi } from './ci.mjs';
import { isBlank, notApplicable, oneLine } from './markdown.mjs';
import { BASELINE_MARKER } from './report.mjs';
import { OTHER_EVIDENCE, parsePullRequest, RESULTS, reviewTarget, SCIENCE_EVIDENCE } from './pull-request.mjs';

const MAX_ROUNDS = 3;
const WAIVABLE = /^(?:ci:.+|issue\.blocked|ux\.captures|work\.size)$/;
const TEST_OR_DOC = /^(?:docs|kernels\/test-data)\/|\/__tests__\/|\.(?:md|test\.[cm]?[jt]s)$|^package-lock\.json$/;
const POINTER = /https?:\/\/|`[^`]+`|#\d+|\b[\w./-]+\.(?:mjs|ts|js|py|sh|md|json|yml|svelte)\b/;
const reviewer = ({ by }) => by.app ?? `@${by.name}`;
const NO_BLOCKERS = /^none\.?$/i;
const short = (sha) => sha.slice(0, 7);

function changeSize(files, policy) {
  const paths = files.flatMap((file) => [file.filename, file.previous_filename].filter(Boolean));
  return {
    files: files.length,
    paths,
    lines: files.filter((file) => !TEST_OR_DOC.test(file.filename)).reduce((sum, file) => sum + file.changes, 0),
    // Binary files report no line changes, so count them as unmeasured instead of free.
    binaries: files.filter((file) => !file.changes && !file.patch && file.status !== 'renamed').map((file) => file.filename),
    protectedPaths: paths.filter((path) => policy.protectedPaths.some((entry) => (entry.endsWith('/') ? path.startsWith(entry) : path === entry))
      || /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/.test(path)),
  };
}

/**
 * An issue stays assessed once a baseline was reported or approved on it, so
 * renaming a heading does not release it.
 */
const isAssessed = ({ issue, comments }, policy) => hasAssessment(issue)
  || comments.some(({ user, body }) => user?.type === 'Bot' && body?.startsWith(BASELINE_MARKER))
  || readAttestations(comments, policy).accepted.some(({ verb }) => verb === 'approve');

function checkMatrix({ work, baseline, attestations, add }) {
  const agreedTo = (wanted) => new Set(attestations.filter(({ verb, baseline: agreed }) => verb === wanted && agreed === baseline.digest)
    .flatMap(({ ids }) => ids));
  const deferred = agreedTo('defer');
  const dropped = agreedTo('drop');
  const ids = baseline.criteria.map(({ id }) => id);
  if (!work.hasMatrix) {
    add('block', 'matrix.missing', 'The PR has no acceptance matrix.', 'Add an `## Acceptance` table with one row per criterion of the issue.');
    return;
  }
  if (work.missingColumns.length) {
    add('block', 'matrix.columns', `The acceptance matrix lacks these columns: ${work.missingColumns.join(', ')}.`);
    return;
  }
  for (const row of work.rows) {
    if (!row.id) add('block', 'matrix.row', `The matrix row "${row.label.slice(0, 60)}" does not start with a criterion ID such as A1.`);
    else if (!ids.includes(row.id)) add('block', 'matrix.row', `The matrix has ${row.id}, which is not a criterion of the issue.`);
  }
  const science = baseline.applicable['Scientific validity'];
  let partial = false;
  for (const { id, text, postMerge, mayBeNa } of baseline.criteria) {
    const rows = work.rows.filter((row) => row.id === id);
    const bad = (message, fix) => add('block', `criterion:${id}`, message, fix);
    if (rows.length !== 1) {
      bad(rows.length ? `${id} has ${rows.length} rows in the matrix.` : `${id} has no row in the matrix: "${text.slice(0, 80)}".`);
      continue;
    }
    const [row] = rows;
    if (!RESULTS.includes(row.result)) {
      bad(`${id} has no valid result.`, `Use one of: ${RESULTS.join(', ')}.`);
      continue;
    }
    if (row.result === 'fail' || row.result === 'pending') {
      bad(`${id} is marked ${row.result}.`, 'Finish it in this PR, or ask the maintainer to defer it.');
      continue;
    }
    if (row.result === 'n/a') {
      const reason = notApplicable(row.evidence)?.reason ?? row.evidence;
      if (isBlank(reason) || reason.length < 15) bad(`${id} is N/A without a reason in its Evidence cell.`);
      // N/A removes an agreed requirement, so it needs the same agreement as any other change of scope.
      else if (!mayBeNa && !dropped.has(id)) {
        bad(`${id} is marked n/a, but the approved baseline does not allow that.`,
          `Meet it, or the maintainer posts on this PR: \`/acceptance drop ${id} ${baseline.digest} <reason>\``);
      }
      continue;
    }
    if (row.result === 'deferred' || row.result === 'post-merge') {
      partial = true;
      if (!deferred.has(id) && !(row.result === 'post-merge' && postMerge)) {
        bad(`${id} is marked ${row.result}, but the maintainer has not agreed to that.`,
          `Finish it, or the maintainer posts on this PR: \`/acceptance defer ${id} ${baseline.digest} <reason>\``);
      } else if (isBlank(row.evidence)) bad(`${id} is ${row.result}, but its Evidence cell does not say how it will be confirmed.`);
      continue;
    }
    if (isBlank(row.environment)) bad(`${id} does not say which environment, catalog or data mode was checked.`);
    if (isBlank(row.evidence) || !POINTER.test(row.evidence)) {
      bad(`${id} has no evidence a reviewer can follow.`, 'Link it, or give a reproducible command, test file or scenario in backticks.');
    }
    const unknown = row.types.filter((type) => !SCIENCE_EVIDENCE.includes(type) && !OTHER_EVIDENCE.includes(type));
    if (!row.types.length || unknown.length) {
      bad(`${id} has ${unknown.length ? `an unknown evidence type (${unknown.join(', ')})` : 'no evidence type'}.`,
        `Use: ${[...SCIENCE_EVIDENCE, ...OTHER_EVIDENCE].join(', ')}.`);
    }
    if (row.types.includes('reference implementation') && !/shared inputs?:/i.test(row.evidence)) {
      bad(`${id} relies on a reference implementation without naming the inputs both share.`, 'Add `Shared inputs: …` to its evidence.');
    }
  }
  if (science && !work.rows.some((row) => row.result === 'pass' && row.types.some((type) => SCIENCE_EVIDENCE.includes(type)))) {
    add('block', 'matrix.science', 'Scientific validity applies, but no passing criterion has scientific evidence.', `Classify it as: ${SCIENCE_EVIDENCE.join(', ')}.`);
  }
  if (partial && work.closes) {
    add('block', 'issue.closes', 'The PR says `Closes`, but some criteria are deferred or confirmed after merge.', 'Use `Refs` and keep the issue open.');
  }
}

/** Latest verdict per reviewer; a maintainer's own verdict outranks an agent's. */
function checkReview({ facts, attestations, target, baseline, work, maintainerOnly, required, makers, unknownCommits, add, notices }) {
  const head = facts.pr.head.sha;
  const resumed = attestations.findLast(({ verb }) => verb === 'resume')?.at ?? '';
  const verdicts = attestations.filter(({ verb }) => verb === 'review');
  const rounds = new Set(verdicts.filter(({ by, verdict, at }) => by.role === 'agent' && verdict === 'changes' && at > resumed)
    .map((verdict) => verdict.head)).size;
  const latest = new Map();
  for (const verdict of verdicts) latest.set(reviewer(verdict), verdict);
  const ordered = [...latest.values()].sort((a, b) => (a.by.role === b.by.role ? b.at.localeCompare(a.at) : a.by.role === 'maintainer' ? -1 : 1));
  const isCurrent = (verdict) => verdict.target === target && (!verdict.head || verdict.head === head);
  const current = ordered.filter(isCurrent);

  const changes = facts.reviews.filter(({ user, state, author_association: standing }) => user
    && ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(standing) && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(state))
    .reduce((map, review) => map.set(review.user.login, review), new Map());
  for (const [login, review] of changes) {
    if (review.state === 'CHANGES_REQUESTED') add('block', 'review.changes', `${login} requested changes in a GitHub review.`, 'Resolve it, then have it dismissed or replaced.');
  }
  // An objection outlives new commits. Only an acceptance of what is here now
  // settles it, from that reviewer or a maintainer: one for another head or other
  // evidence says nothing about this version.
  const settles = (accept, objected) => accept.verdict === 'accept' && isCurrent(accept)
    && (accept.by.role === 'maintainer' || (reviewer(accept) === reviewer(objected) && NO_BLOCKERS.test(accept.blockers)));
  const objection = verdicts.findLast((verdict, i) => verdict.verdict === 'changes'
    && !verdicts.slice(i + 1).some((later) => settles(later, verdict)));
  if (objection) {
    if (objection.head === head) add('block', 'review.changes', `${objection.by.name} asked for changes on this head: ${objection.url}`);
    else add('wait', 'review.changes', `${objection.by.name} asked for changes on ${objection.head ? short(objection.head) : 'an earlier version'} and has not accepted this version: ${objection.url}`);
  }

  if (!required) return null;
  const why = (verdict) => {
    if (verdict.by.role === 'maintainer') return null;
    if (maintainerOnly) return `${maintainerOnly}, so it needs the maintainer's own verdict`;
    if (!makers.length) return 'it is not known which agent implemented this PR, so no agent can count as independent';
    if (unknownCommits) return `${unknownCommits} of the commits do not show who wrote them, so ${verdict.by.name} cannot be shown to be independent`;
    if (makers.some(({ app }) => app === verdict.by.app)) return `${verdict.by.name} worked on this PR, so its review is not independent`;
    if (rounds >= MAX_ROUNDS) return `${rounds} rounds asked for changes, so a human has to decide`;
    return null;
  };
  const accepts = current.filter(({ verdict }) => verdict === 'accept');
  const accepted = accepts.find((verdict) => !why(verdict));
  if (!accepted) {
    if (objection) return null;
    const refused = accepts[0];
    const stale = ordered.find(({ verdict }) => verdict === 'accept');
    if (refused) add('wait', 'review.independent', `The review by ${refused.by.name} does not count: ${why(refused)}.`);
    else if (stale) {
      const changed = !stale.head || stale.head === head ? 'the baseline, the evidence or what the PR closes changed' : `it covers ${short(stale.head)}, and the head is now ${short(head)}`;
      add('wait', 'review.stale', `The review by ${stale.by.name} is out of date: ${changed}.`);
    } else {
      add('wait', 'review.missing', maintainerOnly
        ? `${maintainerOnly}, so the maintainer has to review this head.`
        : 'No independent review covers this head yet.');
    }
    if (rounds >= MAX_ROUNDS && !refused) notices.push(`${rounds} review rounds asked for changes. The maintainer decides now, or posts \`/acceptance resume\` to allow more.`);
    return null;
  }

  if (!NO_BLOCKERS.test(accepted.blockers) && !(accepted.by.role === 'maintainer' && !accepted.blockers)) {
    add('block', 'review.incomplete', `The review by ${accepted.by.name} accepts the PR but does not say \`Blockers: None\`.`);
  }
  if (accepted.by.role === 'agent') {
    for (const [name, value] of [['Evidence gaps', accepted.gaps], ['Human test', accepted.humanTest]]) {
      if (isBlank(value)) add('block', 'review.incomplete', `The review by ${accepted.by.name} has no \`${name}\` line.`);
    }
  }
  if (baseline && !(accepted.asStated && accepted.by.role === 'maintainer')) {
    const wrong = baseline.criteria.filter(({ id }) => accepted.criteria.get(id) !== work.rows.find((row) => row.id === id)?.result)
      .map(({ id }) => id);
    if (wrong.length) add('block', 'review.criteria', `The review by ${accepted.by.name} does not confirm the matrix for ${wrong.join(', ')}.`, 'Its `Criteria` line must give each criterion the result the reviewer found.');
  }
  return accepted;
}

/** `merged` looks back at a PR that is already in: only the result matters then. */
export function evaluate(facts, policy, { merged = false } = {}) {
  const { pr, issue } = facts;
  const findings = [];
  const notices = [];
  const add = (level, code, message, fix, command) => findings.push({ level, code, message, fix, command });
  const head = pr.head.sha;
  const work = parsePullRequest(pr.body);
  const read = readAttestations([...facts.prComments, ...facts.issueComments], policy);
  // `defer`, `except`, `resume` and `review` are about one PR; a baseline may be
  // approved on the issue or on a PR.
  const own = new Set(facts.prComments.map(({ html_url: url }) => url));
  const attestations = read.accepted.filter(({ verb, url }) => verb === 'approve' || own.has(url));
  const makers = implementers(facts, policy);
  const size = changeSize(facts.files, policy);

  if (pr.draft && !merged) add('wait', 'pr.draft', 'The PR is still a draft.');
  for (const { name } of pr.labels) {
    if (policy.blockingLabels[name]) add('wait', `label:${name}`, `Label \`${name}\`: ${policy.blockingLabels[name]}.`);
  }
  if (facts.sameHead.length) add('block', 'pr.shared-head', `This head is also the head of ${facts.sameHead.map((n) => `#${n}`).join(', ')}, and a check belongs to a commit, not to a PR.`, 'Close one of them or push a commit.');
  if (facts.tooManyClosing) add('block', 'issue.closes', `The PR would close ${facts.tooManyClosing} issues, which is more than the check reads.`, 'Close only the issues this PR completes.');
  if (facts.linksUnread) notices.push('Issues linked in the PR sidebar could not be read here. The workflow reads them.');

  let baseline = null;
  const maintainerOnly = size.protectedPaths.length ? `It changes protected files (${size.protectedPaths.slice(0, 3).join(', ')}${size.protectedPaths.length > 3 ? ', …' : ''})` : null;
  let reviewRequired = true;

  for (const name of work.ambiguous) {
    add('block', 'pr.sections', `The PR has more than one "${name}" section, so it is unclear which one counts.`, 'Merge them into one.');
  }
  if (!work.type) {
    add('block', 'work.type', 'The PR does not say what type of work it is.', 'Under `## Work type`, write `- Type: lightweight` or `- Type: significant`.');
    reviewRequired = false;
  } else if (work.type === 'lightweight') {
    if (!work.reason) add('block', 'work.reason', 'The PR does not say why this work is lightweight.', 'Add one sentence to `- Reason:`.');
    if (!work.testPlan) add('block', 'work.test-plan', 'The Test plan is empty.');
    const bounds = [];
    if (size.files > policy.lightweight.maxFiles) bounds.push(`${size.files} files (limit ${policy.lightweight.maxFiles})`);
    if (size.lines > policy.lightweight.maxChangedLines) bounds.push(`${size.lines} changed lines outside tests and docs (limit ${policy.lightweight.maxChangedLines})`);
    if (size.binaries.length) bounds.push(`${size.binaries.length} binary or unmeasured files`);
    reviewRequired = bounds.length > 0 || Boolean(maintainerOnly);
    for (const entry of facts.closedIssues) {
      const { issue: closed } = entry;
      const criteria = parseBaseline(closed).criteria.length;
      if (criteria && !isAssessed(entry, policy)) notices.push(`Merging closes #${closed.number}, which lists ${criteria} acceptance criteria. Check that all of them are met.`);
    }
    if (bounds.length) {
      add('block', 'work.size', `This is larger than lightweight work can be: ${bounds.join(', ')}.`,
        'Take the significant route, or the maintainer gives an exception for this head. It then still needs a review.');
    }
  } else {
    if (!work.issue || !issue) {
      add('block', 'issue.link', 'A significant PR must link its implementation issue.', 'Under `## Work type`, write `- Implementation issue: Closes #N` or `Refs #N`.');
    } else if (issue.pull_request) add('block', 'issue.link', `#${work.issue} is a pull request, not an issue.`);
    else {
      baseline = parseBaseline(issue);
      if (issue.state !== 'open' && !merged) add('block', 'issue.closed', `#${work.issue} is closed.`);
      if (/^initiative:/i.test(issue.title) || issue.sub_issues_summary?.total > 0) {
        add('block', 'issue.parent', `#${work.issue} is a parent issue.`, 'Link the specific issue this PR implements.');
      }
      for (const problem of baseline.problems) add('block', problem.code, problem.message, `Edit #${work.issue}.`);
      const open = facts.blockers.filter(({ state }) => state !== 'closed')
        .map(({ number, state, native }) => `#${number}${state === 'open' ? '' : ', which could not be read'}${native ? '' : ' (declared in the issue, not linked in its sidebar yet)'}`);
      if (open.length) add('block', 'issue.blocked', `#${work.issue} is blocked by ${open.join(', ')}.`);

      const approval = attestations.findLast(({ verb }) => verb === 'approve');
      const directed = !baseline.directionRequired
        || attestations.some(({ verb, baseline: agreed, direction }) => verb === 'approve' && agreed === baseline.digest && direction);
      // An incomplete issue has to change first, which would void an approval given now.
      const command = baseline.problems.length ? null : `/acceptance approve ${baseline.digest}${baseline.directionRequired ? ' direction' : ''}`;
      if (approval?.baseline !== baseline.digest) {
        add('wait', approval ? 'baseline.changed' : 'baseline.unapproved', approval
          ? `The scope or acceptance of #${work.issue} changed after it was approved (${approval.url}). Its edit history shows what changed.`
          : `The maintainer has not approved the scope and acceptance of #${work.issue}.`,
        command ? null : 'That can wait until the points about the issue are fixed.', command);
      } else if (!directed) add('wait', 'direction', `The direction of #${work.issue} needs the maintainer's approval too.`, null, command);
      checkMatrix({ work, baseline, attestations, add });
      if (baseline.applicable.UX) {
        if (!/!\[[^\]]*\]\(|<(?:img|video)\b|https?:\/\/\S+/i.test(work.captures)) {
          add('block', 'ux.captures', 'UX applies, but the PR has no before and after captures or clip.', 'Add them under `## Screenshots / clips`.');
        }
      }
    }
    if (!work.testPlan) add('block', 'work.test-plan', 'The Test plan is empty.');
  }

  // An assessed issue cannot be closed by a PR that does not account for it.
  for (const entry of facts.closedIssues) {
    const other = entry.issue;
    if (isAssessed(entry, policy) && !(work.type === 'significant' && other.number === work.issue)) {
      add('block', 'issue.closes', `Merging would close #${other.number}, whose acceptance this PR does not account for.`, 'Use `Refs`, or make it the implementation issue.');
    } else if (other.sub_issues_summary && other.sub_issues_summary.completed < other.sub_issues_summary.total) {
      add('block', 'issue.closes', `Merging would close #${other.number}, which still has open sub-issues.`, 'Use `Refs`.');
    }
  }
  if (work.type === 'significant' && work.issue && !work.closes && facts.closedIssues.some(({ issue: { number } }) => number === work.issue)) {
    add('block', 'issue.closes', `The PR refers to #${work.issue} with \`Refs\`, but its text, a commit message or a sidebar link would close it.`);
  }

  const target = reviewTarget({ head, baseline, work, closing: facts.closing });
  for (const finding of evaluateCi({ runs: facts.runs, jobs: facts.jobs, head, paths: size.paths }, policy)) add(finding.level, finding.code, finding.message);

  const review = checkReview({ facts, attestations, target, baseline, work, maintainerOnly, required: reviewRequired, makers, unknownCommits: unattributed(facts, policy).length, add, notices });

  const waived = [];
  const remaining = findings.filter((finding) => {
    const exception = attestations.findLast(({ verb, code, head: at }) => verb === 'except' && at === head && code === finding.code);
    if (!exception) return true;
    if (!WAIVABLE.test(finding.code)) {
      notices.push(`An exception for \`${finding.code}\` was ignored: that rule cannot be waived.`);
      return true;
    }
    waived.push({ ...finding, by: exception.by.name, reason: exception.reason, url: exception.url });
    return false;
  });
  // Anyone can comment on a public PR, so show only the latest few.
  for (const { verb, why, by, url } of read.ignored.slice(-5)) notices.push(`\`/acceptance ${oneLine(verb)}\` by ${by} was ignored because ${why}: ${url}`);

  return {
    number: pr.number, head, type: work.type, findings: remaining, waived, notices, review,
    baseline, target, issue: work.issue, maintainerReview: Boolean(maintainerOnly),
    canWaive: remaining.filter(({ code }) => WAIVABLE.test(code)).map(({ code }) => code),
    state: remaining.some(({ level }) => level === 'block') ? 'blocked' : remaining.length ? 'waiting' : 'ready',
  };
}
