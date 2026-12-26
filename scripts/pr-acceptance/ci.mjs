/**
 * CI for exactly this head, read from the workflow runs of its pull_request
 * events. A skipped targeted job is legitimate only when the job that selects
 * targeted checks succeeded in the same run: otherwise nothing decided to skip.
 */
const PASSED = new Set(['success', 'skipped', 'neutral']);
const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
export const ciCode = (name) => `ci:${slug(name)}`;

const pathOf = (run) => run.path.split('@')[0];

export function latestRuns(runs, head) {
  const latest = new Map();
  for (const run of runs) {
    if (run.head_sha !== head || run.event !== 'pull_request') continue;
    const previous = latest.get(pathOf(run));
    if (!previous || run.run_number > previous.run_number) latest.set(pathOf(run), run);
  }
  return latest;
}

const matches = (path, pattern) => (pattern.endsWith('/**') ? path.startsWith(pattern.slice(0, -2)) : path === pattern);

export function evaluateCi({ runs, jobs, head, paths }, policy) {
  const findings = [];
  const add = (level, name, message) => findings.push({ level, code: ciCode(name), message });
  const latest = latestRuns(runs, head);
  for (const path of policy.ci.ignored) latest.delete(path);
  // A path-filtered workflow that has not appeared yet leaves no trace to wait for.
  for (const { workflow, paths: patterns } of policy.ci.expected) {
    if (!latest.has(workflow) && paths.some((path) => patterns.some((pattern) => matches(path, pattern)))) {
      add('wait', workflow.split('/').at(-1), `The changed files call for \`${workflow}\`, but it has not run on this head.`);
    }
  }
  const main = latest.get(policy.ci.workflow);
  const { required, selector, targeted } = policy.ci;

  if (!main) {
    add('block', 'run', 'CI has not run for this head. Push a commit, or close and reopen the PR if it was retargeted to `main`.');
  } else {
    const byName = new Map(jobs.map((job) => [job.name, job]));
    const selected = byName.get(selector)?.conclusion === 'success';
    for (const name of new Set([...required, selector, ...targeted, ...byName.keys()])) {
      const job = byName.get(name);
      if (!job) {
        if (main.status === 'completed') add('block', name, `CI job **${name}** is missing from the run for this head.`);
        else add('wait', name, `CI job **${name}** has not started yet.`);
      } else if (job.status !== 'completed') add('wait', name, `CI job **${name}** is still running.`);
      else if (job.conclusion === 'success') continue;
      else if (job.conclusion !== 'skipped') add('block', name, `CI job **${name}** ended as ${job.conclusion}.`);
      else if (required.includes(name) || name === selector) add('block', name, `CI job **${name}** was skipped, but it is always required.`);
      else if (!selected) add('block', name, `CI job **${name}** was skipped, but **${selector}** did not succeed, so nothing decided it could be.`);
    }
    if (!findings.length && main.status !== 'completed') add('wait', 'run', 'The CI run for this head has not finished.');
  }

  for (const [path, run] of latest) {
    if (path === policy.ci.workflow) continue;
    if (run.status !== 'completed' || run.conclusion === 'action_required') add('wait', run.name, `Workflow **${run.name}** has not finished.`);
    else if (!PASSED.has(run.conclusion)) add('block', run.name, `Workflow **${run.name}** ended as ${run.conclusion}.`);
  }
  return findings;
}
