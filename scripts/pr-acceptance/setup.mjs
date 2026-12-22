/**
 * Is it safe to enforce? Checks the settings that the guarantees in
 * docs/development-workflow.md rest on. Reads only, with an administrator's token.
 */
import { newestStatus, openPullRequests } from './github.mjs';

const ENVIRONMENT = 'pr-acceptance';
const ACTIONS_APP_ID = 15368;

export async function collectSetup(client, branch = 'main') {
  const optional = (promise) => promise.catch((error) => {
    if (/HTTP 404/.test(error.message)) return null;
    throw error;
  });
  const environment = await optional(client.get(`/environments/${ENVIRONMENT}`));
  const names = async (path, key) => (await optional(client.list(path, key)) ?? []).map(({ name }) => name);
  const variables = Object.fromEntries((await client.list('/actions/variables', 'variables')).map(({ name, value }) => [name, value]));
  const rules = await client.list(`/rules/branches/${branch}`);
  const rulesets = await Promise.all([...new Set(rules.map((rule) => rule.ruleset_id))].map((id) => client.get(`/rulesets/${id}`)));
  const prs = [];
  for (const pr of await openPullRequests(client, branch)) prs.push({ number: pr.number, status: await newestStatus(client, pr.head.sha) });
  return {
    branch, environment, variables, rules, rulesets, prs,
    repository: await client.get(''),
    allowedBranches: environment ? await names(`/environments/${ENVIRONMENT}/deployment-branch-policies`, 'branch_policies') : [],
    environmentSecrets: environment ? await names(`/environments/${ENVIRONMENT}/secrets`, 'secrets') : [],
    repositorySecrets: await names('/actions/secrets', 'secrets'),
  };
}

export function checkSetup(facts) {
  const { branch, environment, variables, rules, rulesets, prs, repository, allowedBranches, environmentSecrets, repositorySecrets } = facts;
  const appId = Number(variables.PR_ACCEPTANCE_APP_ID);
  const checks = rules.filter(({ type }) => type === 'required_status_checks').flatMap(({ parameters }) => parameters.required_status_checks);
  const requires = (context, id) => checks.some((check) => check.context === context && check.integration_id === id);
  const missing = prs.filter(({ status }) => !status).map(({ number }) => `#${number}`);
  const result = (ok, message) => ({ ok: Boolean(ok), message });
  return [
    result(environment?.deployment_branch_policy?.custom_branch_policies && allowedBranches.length === 1 && allowedBranches[0] === branch,
      `The ${ENVIRONMENT} environment can be used from ${branch} only.`),
    result(environmentSecrets.includes('PR_ACCEPTANCE_APP_KEY') && !repositorySecrets.includes('PR_ACCEPTANCE_APP_KEY'),
      'The publisher key is a secret of that environment, and not of the repository.'),
    result(appId > 0 && appId !== ACTIONS_APP_ID, 'PR_ACCEPTANCE_APP_ID names the publisher App.'),
    result(variables.PR_ACCEPTANCE_MODE === 'enforce' && /^[1-9]\d*$/.test(variables.PR_ACCEPTANCE_FIRST_PR ?? ''),
      'PR_ACCEPTANCE_MODE is enforce, and PR_ACCEPTANCE_FIRST_PR says from which PR.'),
    result(!missing.length, `Every open PR has a result${missing.length ? `; missing on ${missing.join(', ')}` : ''}.`),
    result(rules.some(({ type }) => type === 'pull_request'), `${branch} can only change through a PR.`),
    result(appId > 0 && requires('PR acceptance', appId), 'PR acceptance is required, and only from the publisher App.'),
    result(requires('Fast PR CI', ACTIONS_APP_ID), 'Fast PR CI is required separately.'),
    result(rulesets.length && rulesets.every((ruleset) => ruleset.bypass_actors && !ruleset.bypass_actors.length), 'Nobody can bypass these rules.'),
    result(repository.allow_auto_merge === false, 'Auto-merge is off.'),
  ];
}
