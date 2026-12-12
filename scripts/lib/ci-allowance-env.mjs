// scripts/lib/ci-allowance-env.mjs — verifies the deployment-branch rule of the `ci-allowance` environment.
// Pure Node, no npm packages (scripts/ is checked out on its own in ci-allowance.yml). Used by
// scripts/ci-allowance-env-check.mjs, the step that runs BEFORE the allowance check.
//
// WHY. The classic token in the environment's secret CI_ALLOWANCE_TOKEN reaches every repository of the owner's account.
// What keeps it away from a workflow pushed on another branch is the environment's deployment-branch rule: custom
// policies, exactly one, the branch `main`. GitHub does not create that rule with the secret, so the runbook sets it up
// first and this check fails the run red when it is missing or wider than `main` (defence in depth: a copy of the workflow
// that omits this step is stopped only by the rule itself). The same rule needs the secret to sit ONLY in that environment:
// `secrets.CI_ALLOWANCE_TOKEN` falls back to a repository or organisation secret of the same name, and those are readable
// by a workflow on every branch with no environment at all, so the check also requires the environment secret to exist and
// no repository or organisation secret of that name. Nothing here ever prints a token, only the problems found.

export const ENVIRONMENT = 'ci-allowance'
export const ALLOWED_BRANCH = 'main'
export const SECRET = 'CI_ALLOWANCE_TOKEN'

// Why a run of verifyEnvironment failed, so the step and the job summary can name the real cause instead of always blaming the
// branch rule: 'token' (HTTP 401: expired or revoked), 'access' (403/404 on the environment: wrong account, scope or SSO),
// 'unreadable' (no HTTP answer at all: network, or a timed-out call), 'busy' (GitHub answered 5xx, 429, or 403 for an exhausted
// rate limit: nothing is known to be wrong, the next run retries), 'environment' (read fine, the setup is wrong).
export const KINDS = ['token', 'access', 'unreadable', 'busy', 'environment']
const TOKEN_REFUSED = 'the token was refused (HTTP 401): it is expired or revoked; rotate it (.github/workflows/README.md, CI allowance, "Rotation")'
const GITHUB_BUSY = 'GitHub is busy or rate-limited (a server error or a rate limit, not a problem with the token or the environment); the next run retries'
const NO_ACCESS = 'the token cannot see the repository or environment (wrong account, missing repo scope, SSO)'
// A 403 is a rate limit (not a permission problem) when its body says so or the headers show the budget is spent
// (ghGet may add `rateLimitRemaining`, the x-ratelimit-remaining header). The token's 5,000 calls an hour are shared with every
// local session of the same account, so this is a realistic answer.
const isRateLimited = (r) => r.status === 429 || (r.status === 403 && (/rate limit/i.test(String(r.json?.message ?? '')) || String(r.rateLimitRemaining ?? '') === '0'))
class ReadFailure extends Error {
  constructor(message, kind) { super(message); this.kind = kind }
}

/**
 * @param {object|null} environment parsed `GET repos/{repo}/environments/{name}`
 * @param {object|null} policies parsed `GET repos/{repo}/environments/{name}/deployment-branch-policies`
 * @returns {{ ok: boolean, problems: string[] }}
 */
export function checkEnvironmentPolicy(environment, policies) {
  const problems = []
  const dbp = environment && typeof environment === 'object' ? environment.deployment_branch_policy : undefined
  if (!dbp || typeof dbp !== 'object') {
    problems.push('the environment has no deployment-branch rule at all (any branch could use the secret)')
  } else {
    if (dbp.custom_branch_policies !== true) problems.push('custom_branch_policies is not true (the environment is open to all branches or to every protected branch)')
    if (dbp.protected_branches !== false) problems.push('protected_branches is not false (the environment must use a custom branch list, not "protected branches only")')
  }
  const list = policies && typeof policies === 'object' && Array.isArray(policies.branch_policies) ? policies.branch_policies : null
  if (!list) {
    problems.push('the list of deployment-branch policies could not be read')
  } else {
    const total = typeof policies.total_count === 'number' ? policies.total_count : list.length
    const isMain = (p) => p && p.name === ALLOWED_BRANCH && (p.type === undefined || p.type === 'branch')
    if (total !== 1 || list.length !== 1 || !isMain(list[0])) {
      const names = list.map((p) => `${p?.type ?? 'branch'}:${String(p?.name ?? '?')}`).join(', ') || 'none'
      problems.push(`the deployment-branch policies must be exactly one branch policy named "${ALLOWED_BRANCH}" (found ${total}: ${names})`)
    }
  }
  return { ok: problems.length === 0, problems }
}

/**
 * Where the secret sits, from the HTTP answers about it (metadata only, never a value).
 * @param {{ status: number, json: object|null }} environmentSecret GET environments/{name}/secrets/{SECRET}: must be 200
 * @param {{ status: number, json: object|null }} repoSecret GET actions/secrets/{SECRET}: must be 404
 * @param {{ status: number, json: object|null }} orgSecrets GET actions/organization-secrets: 200 and no SECRET in the list
 * @returns {{ ok: boolean, problems: string[] }}
 */
export function checkSecretPlacement(environmentSecret, repoSecret, orgSecrets) {
  const problems = []
  if (environmentSecret?.status === 404) problems.push(`the secret ${SECRET} does not exist in the environment (set it with --env, after the deployment-branch rule)`)
  else if (environmentSecret?.status !== 200) problems.push(`could not confirm that the secret ${SECRET} is in the environment (HTTP ${environmentSecret?.status ?? 'no answer'})`)
  if (repoSecret?.status === 200) problems.push(`a REPOSITORY secret named ${SECRET} exists (every branch can read it, no environment needed): delete it`)
  else if (repoSecret?.status !== 404) problems.push(`could not confirm that there is no repository secret ${SECRET} (HTTP ${repoSecret?.status ?? 'no answer'})`)
  if (orgSecrets?.status !== 200 || !orgSecrets.json || !Array.isArray(orgSecrets.json.secrets)) {
    problems.push(`could not read the organisation secrets to confirm there is none named ${SECRET} (HTTP ${orgSecrets?.status ?? 'no answer'})`)
  } else {
    const list = orgSecrets.json.secrets
    if (typeof orgSecrets.json.total_count === 'number' && orgSecrets.json.total_count > list.length) problems.push(`the organisation secrets list is longer than the page read (${orgSecrets.json.total_count}), so ${SECRET} could not be ruled out`)
    else if (list.some((s) => s && s.name === SECRET)) problems.push(`an ORGANISATION secret named ${SECRET} is visible to this repository (every branch can read it, no environment needed): remove it or narrow its access`)
  }
  return { ok: problems.length === 0, problems }
}

/**
 * Reads the environment, its policy list and where the secret sits through `ghGet(apiPath)` (which returns
 * `{ status, json, rateLimitRemaining? }` for ANY HTTP answer and throws an Error with a token-free message only when there was none) and checks them.
 * @param {(apiPath: string) => { status: number, json: object|null }} ghGet
 * @param {string} repo `owner/name`
 * @returns {{ ok: boolean, kind?: string, problems: string[] }} kind (one of KINDS) is set only when not ok
 */
export function verifyEnvironment(ghGet, repo, name = ENVIRONMENT) {
  let environment, policies, environmentSecret, repoSecret, orgSecrets
  try {
    // A 401 on ANY read means the token itself is dead (every other read would say the same), whatever the endpoint.
    const get = (apiPath) => {
      const r = ghGet(apiPath)
      if (r.status === 401) throw new ReadFailure(TOKEN_REFUSED, 'token')
      // A server error or an exhausted rate limit says nothing about the token or the setup: never "fix the environment".
      if (r.status >= 500 || isRateLimited(r)) throw new ReadFailure(`${GITHUB_BUSY}: gh api ${apiPath.split('?')[0]} answered HTTP ${r.status}`, 'busy')
      return r
    }
    const read = (apiPath, first = false) => {
      const r = get(apiPath)
      const shown = `gh api ${apiPath.split('?')[0]} answered HTTP ${r.status}`
      if (first && (r.status === 403 || r.status === 404)) throw new ReadFailure(`${NO_ACCESS}: ${shown}`, 'access')
      if (r.status !== 200) throw new ReadFailure(shown, 'environment')
      return r.json
    }
    environment = read(`repos/${repo}/environments/${name}`, true)
    policies = read(`repos/${repo}/environments/${name}/deployment-branch-policies?per_page=100`)
    environmentSecret = get(`repos/${repo}/environments/${name}/secrets/${SECRET}`)
    repoSecret = get(`repos/${repo}/actions/secrets/${SECRET}`)
    orgSecrets = get(`repos/${repo}/actions/organization-secrets?per_page=100`)
  } catch (e) {
    const kind = e instanceof ReadFailure ? e.kind : 'unreadable'
    return { ok: false, kind, problems: [`could not read the environment "${name}": ${e instanceof Error ? e.message : String(e)}`] }
  }
  const a = checkEnvironmentPolicy(environment, policies)
  const b = checkSecretPlacement(environmentSecret, repoSecret, orgSecrets)
  const ok = a.ok && b.ok
  const problems = [...a.problems, ...b.problems]
  return ok ? { ok, problems } : { ok, kind: 'environment', problems }
}
