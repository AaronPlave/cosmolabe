/**
 * `/acceptance …` commands and who may give them.
 *
 * Agents here act through the maintainer's own GitHub account, so a login alone
 * proves nothing. GitHub records the app a comment was posted through in
 * `performed_via_github_app`, and that field is what separates a maintainer
 * from an agent. GitHub sets it, so an App cannot avoid it. It is empty for
 * github.com, and also for a personal token or `gh` login: whoever holds the
 * maintainer's own credentials is the maintainer here. See "What this
 * guarantees" in docs/development-workflow.md.
 */
import { cleanBody, fields, oneLine, scanLines } from './markdown.mjs';

const SHA = /^[0-9a-f]{40}$/;
const HASH = /^[0-9a-f]{16}$/;
const REVIEW_FIELDS = ['Criteria', 'Blockers', 'Evidence gaps', 'Human test'];
const MAINTAINER_ONLY = new Set(['approve', 'defer', 'drop', 'except', 'resume']);

export function identify(comment, policy) {
  const login = comment.user?.login;
  const app = comment.performed_via_github_app?.slug ?? null;
  if (comment.user?.type === 'Bot') return { role: 'none', name: login };
  if (!app) return { role: policy.maintainers.includes(login) ? 'maintainer' : 'none', name: login };
  const agent = policy.agents.find((entry) => entry.app === app);
  return agent && policy.agentAccounts.includes(login)
    ? { role: 'agent', app, name: agent.name }
    : { role: 'none', name: `${login} through ${app}` };
}

function parseCommand(line, rest, maintainer) {
  const words = line.trim().split(/\s+/).slice(1);
  const verb = words[0]?.toLowerCase();
  const reason = (from) => {
    const text = oneLine(words.slice(from).join(' ')).replace(/^(?:reason|because)\b:?\s*/i, '');
    return text.length >= 10 ? text : null;
  };
  const malformed = (usage) => ({ verb, malformed: usage });
  if (verb === 'approve' || verb === 'approve-direction') {
    const direction = verb === 'approve-direction' || words[2]?.toLowerCase() === 'direction';
    return HASH.test(words[1] ?? '') ? { verb: 'approve', baseline: words[1], direction } : malformed('approve <baseline> [direction]');
  }
  if (verb === 'defer' || verb === 'drop') {
    const ids = (words[1] ?? '').split(',').filter(Boolean);
    return ids.length && ids.every((id) => /^A[1-9]\d*$/.test(id)) && HASH.test(words[2] ?? '') && reason(3)
      ? { verb, ids, baseline: words[2], reason: reason(3) } : malformed(`${verb} A5,A6 <baseline> <reason>`);
  }
  if (verb === 'except') {
    return words[1] && SHA.test(words[2] ?? '') && reason(3)
      ? { verb, code: words[1], head: words[2], reason: reason(3) } : malformed('except <code> <full head SHA> <reason>');
  }
  if (verb === 'resume') return { verb };
  if (verb === 'review') {
    const verdict = words[1]?.toLowerCase();
    const head = words.find((word) => SHA.test(word)) ?? null;
    const target = words.find((word) => HASH.test(word)) ?? null;
    const complete = maintainer ? target || verdict === 'changes' : head && target;
    if (!['accept', 'changes'].includes(verdict) || !complete) return malformed('review accept|changes <full head SHA> <review target>');
    const values = fields(rest, REVIEW_FIELDS);
    const criteria = oneLine(values.get('Criteria'));
    return {
      verb, verdict, head, target,
      // Maintainers may accept the matrix as written instead of listing it.
      asStated: !criteria || /^as stated\.?$/i.test(criteria),
      criteria: new Map([...criteria.matchAll(/\b(A[1-9]\d*)[\s:=]+(pass|fail|pending|n\/a|deferred|post-merge)(?![\w-])/gi)]
        .map(([, id, result]) => [id.toUpperCase(), result.toLowerCase()])),
      blockers: oneLine(values.get('Blockers')), gaps: oneLine(values.get('Evidence gaps')),
      humanTest: oneLine(values.get('Human test')),
    };
  }
  return malformed('approve, defer, drop, except, resume or review');
}

/**
 * Commands from comments, oldest first. A command must start its line outside a
 * code block or quotation. Commands that do not count come back as `ignored`
 * with the reason, so a misplaced approval is visible rather than silent.
 */
export function readAttestations(comments, policy) {
  const accepted = [];
  const ignored = [];
  const ordered = [...comments].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id);
  for (const comment of ordered) {
    if (comment.user?.type === 'Bot') continue;
    const lines = scanLines(cleanBody(comment.body));
    const starts = lines.flatMap(({ line, code }, i) => (!code && /^\/acceptance\b/i.test(line) ? [i] : []));
    if (!starts.length) continue;
    const by = identify(comment, policy);
    starts.forEach((start, n) => {
      const rest = lines.slice(start + 1, starts[n + 1]).map(({ line }) => line).join('\n');
      const command = parseCommand(lines[start].line, rest, by.role === 'maintainer');
      const reject = (why) => ignored.push({ verb: command.verb ?? '', why, by: by.name, url: comment.html_url });
      if (by.role === 'none') return reject(`${by.name} is not a maintainer or configured reviewer`);
      if (command.malformed) return reject(`it does not match \`/acceptance ${command.malformed}\``);
      if (comment.updated_at !== comment.created_at) return reject('the comment was edited; post a new one instead');
      if (by.role === 'agent' && MAINTAINER_ONLY.has(command.verb)) {
        return reject(`it was posted through the ${by.name} app, and only a maintainer posting directly on GitHub can give it`);
      }
      return accepted.push({ ...command, by, at: comment.created_at, url: comment.html_url });
    });
  }
  return { accepted, ignored };
}

const wroteCommit = (agent, { commit }) => agent.emails.some((email) => commit.author?.email === email
  || commit.committer?.email === email
  || new RegExp(`^co-authored-by:.*<${email.replace(/[.+]/g, '\\$&')}>`, 'im').test(commit.message));

/** Commits, merges aside, that carry no sign of which agent or person wrote them. */
export const unattributed = (facts, policy) => facts.commits.filter((entry) => (entry.parents?.length ?? 1) < 2
  && !policy.agents.some((agent) => wroteCommit(agent, entry)));

/** Which configured agents worked on this PR. Signals only ever add an agent. */
export function implementers(facts, policy) {
  const { pr, prIssue, commits } = facts;
  const labels = pr.labels.map(({ name }) => name);
  const opener = prIssue.performed_via_github_app?.slug;
  return policy.agents.filter((agent) => agent.app === opener
    || labels.includes(agent.label)
    || agent.branchPrefixes.some((prefix) => pr.head.ref.startsWith(prefix))
    || commits.some((entry) => wroteCommit(agent, entry)));
}
