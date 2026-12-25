/**
 * Is it safe to enforce? Checks the settings that the guarantees in
 * docs/development-workflow.md rest on. Reads only, with an administrator's token.
 * Signing in with the publisher's key is the only way to know which App it is.
 */
import { asPublisher, newestStatus, openPullRequests } from './github.mjs';

const ENVIRONMENT = 'pr-acceptance';
const ACTIONS_APP_ID = 15368;

export async function collectSetup(client, { branch = 'main', publisherKey = null } = {}) {
  const optional = (promise) => promise.catch((error) => {
    if (/HTTP 404/.test(error.message)) return null;
    throw error;
  });
  const environment = await optional(client.get(`/environments/${ENVIRONMENT}`));
  const named = async (path, key) => await optional(client.list(path, key)) ?? [];
  const names = async (path, key) => (await named(path, key)).map(({ name }) => name);
  const variables = Object.fromEntries((await client.list('/actions/variables', 'variables')).map(({ name, value }) => [name, value]));
  const rules = await client.list(`/rules/branches/${branch}`);
  const rulesets = await Promise.all([...new Set(rules.map((rule) => rule.ruleset_id))].map((id) => client.get(`/rulesets/${id}`)));
  const prs = [];
  for (const pr of await openPullRequests(client, branch)) prs.push({ number: pr.number, status: await newestStatus(client, pr.head.sha) });
  let publisher = { problem: 'run this again with `--publisher-key <file>`' };
  if (publisherKey && variables.PR_ACCEPTANCE_APP_ID) {
    try {
      ({ publisher } = await asPublisher(client, { appId: variables.PR_ACCEPTANCE_APP_ID, key: publisherKey }));
    } catch (error) { publisher = { problem: error.message }; }
  }
  return {
    publisher, branch, environment, variables, rules, rulesets, prs,
    repository: await client.get(''),
    allowedBranches: environment ? await named(`/environments/${ENVIRONMENT}/deployment-branch-policies`, 'branch_policies') : [],
    environmentSecrets: environment ? await names(`/environments/${ENVIRONMENT}/secrets`, 'secrets') : [],
    repositorySecrets: await names('/actions/secrets', 'secrets'),
  };
}

export function checkSetup(facts) {
  const { publisher, branch, environment, variables, rules, rulesets, prs, repository, allowedBranches, environmentSecrets, repositorySecrets } = facts;
  const appId = Number(variables.PR_ACCEPTANCE_APP_ID);
  const checks = rules.filter(({ type }) => type === 'required_status_checks').flatMap(({ parameters }) => parameters.required_status_checks);
  const requires = (context, id) => checks.some((check) => check.context === context && check.integration_id === id);
  const granted = Object.entries(publisher.installation?.permissions ?? {}).filter(([name]) => name !== 'metadata').map((entry) => entry.join(': '));
  const narrow = granted.length === 1 && granted[0] === 'statuses: write'
    && publisher.installation.repository_selection === 'selected' && !publisher.installation.suspended_at;
  // A status from anyone else, Actions included, is not one that the ruleset accepts.
  const unpublished = prs.filter(({ status }) => !status || status.state === 'error' || !publisher.login || status.creator?.login !== publisher.login)
    .map(({ number }) => `#${number}`);
  const result = (ok, message) => ({ ok: Boolean(ok), message });
  return [
    result(environment?.deployment_branch_policy?.custom_branch_policies && allowedBranches.length === 1
      && allowedBranches[0].name === branch && allowedBranches[0].type === 'branch',
      `The ${ENVIRONMENT} environment can be used from the branch ${branch} only, and from no tag.`),
    result(environmentSecrets.includes('PR_ACCEPTANCE_APP_KEY') && !repositorySecrets.includes('PR_ACCEPTANCE_APP_KEY'),
      'The publisher key is a secret of that environment, and not of the repository.'),
    result(appId > 0 && appId !== ACTIONS_APP_ID, 'PR_ACCEPTANCE_APP_ID names the publisher App.'),
    result(appId > 0 && publisher.app?.id === appId, `The publisher App signs in with its key${publisher.problem ? `: ${publisher.problem}` : ''}.`),
    result(narrow, `The publisher App is active on selected repositories only, and may only write statuses${granted.length ? ` (it has ${granted.join(', ')})` : ''}.`),
    result(variables.PR_ACCEPTANCE_MODE === 'enforce' && /^[1-9]\d*$/.test(variables.PR_ACCEPTANCE_FIRST_PR ?? ''),
      'PR_ACCEPTANCE_MODE is enforce, and PR_ACCEPTANCE_FIRST_PR says from which PR.'),
    result(!unpublished.length, `Every open PR has a result from the publisher App${unpublished.length ? `; not so on ${unpublished.join(', ')}` : ''}.`),
    result(rules.some(({ type }) => type === 'pull_request'), `${branch} can only change through a PR.`),
    result(rules.some(({ type, parameters }) => type === 'pull_request' && parameters?.required_review_thread_resolution === true),
      'Review threads must be resolved before merging.'),
    result(appId > 0 && requires('PR acceptance', appId), 'PR acceptance is required, and only from the publisher App.'),
    result(requires('Fast PR CI', ACTIONS_APP_ID), 'Fast PR CI is required separately.'),
    result(rulesets.length && rulesets.every((ruleset) => ruleset.bypass_actors && !ruleset.bypass_actors.length), 'Nobody can bypass these rules.'),
    result(repository.allow_auto_merge === false, 'Auto-merge is off.'),
  ];
}
