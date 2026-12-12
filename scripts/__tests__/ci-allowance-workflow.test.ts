// The backup workflow for `npm run ci:allowance` (.github/workflows/ci-allowance.yml) and its job-summary helper.
// The shape is pinned because each line is a safety decision: a literal GitHub-hosted runner (a watchdog must not sit on the
// runners it watches), the secret only in step env, read-only token, the main branch only, and the standby number equal to
// the tool's exported constant.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseYaml } from '../pipeline/lib/yaml.mjs'
import { BACKUP_STANDBY_MINUTES } from '../lib/ci-allowance.mjs'
import { summaryMarkdown } from '../lib/ci-allowance-summary.mjs'
import { checkEnvironmentPolicy, checkSecretPlacement, verifyEnvironment } from '../lib/ci-allowance-env.mjs'
import { REQUIRED_HOSTED } from '../lib/runner-groups.mjs'

type Step = { 'timeout-minutes'?: number; name?: string; id?: string; uses?: string; if?: string; env?: Record<string, string>; run?: string; with?: Record<string, unknown> }
const FILE = join(process.cwd(), '.github', 'workflows', 'ci-allowance.yml')
const text = readFileSync(FILE, 'utf8')
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const wf = parseYaml(text) as any
const job = wf.jobs.check
const steps: Step[] = job.steps
const checkStep = steps.find((s) => s.id === 'check')!
const envStep = steps.find((s) => s.id === 'envcheck')!
const clearJob = wf.jobs.clear
const tripwire = wf.jobs.tripwire

describe('ci-allowance.yml shape', () => {
  it('runs on a schedule every 3 hours and by hand, with an apply input that defaults to false; no pull_request trigger', () => {
    expect(Object.keys(wf.on).sort()).toEqual(['schedule', 'workflow_dispatch'])
    expect(wf.on.schedule).toEqual([{ cron: '47 */3 * * *' }])
    expect(wf.on.workflow_dispatch.inputs.apply).toMatchObject({ type: 'boolean', default: false })
    expect(wf.on.workflow_dispatch.inputs.apply.description).toMatch(/dry run/i)
  })
  it('has the job `check` (plus the tripwire pair `clear` and `tripwire`), on the main branch only, on the literal ubuntu-latest, in the ci-allowance environment', () => {
    expect(Object.keys(wf.jobs)).toEqual(['check', 'clear', 'tripwire'])
    expect(job.name).toBe('CI allowance check')
    expect(job.if).toBe("vars.OPS_HOST == 'true' && (github.ref == 'refs/heads/main')") // OPS_HOST gate wraps the unchanged main-only rule
    expect(job['runs-on']).toBe('ubuntu-latest')
    expect(JSON.stringify(wf)).not.toMatch(/CI_RUNNER_/)
    expect(job.environment).toBe('ci-allowance')
    expect(job['timeout-minutes']).toBe(25)
  })
  it('has read-only contents permissions, nothing else, and one non-cancelling concurrency group', () => {
    expect(wf.permissions).toEqual({ contents: 'read' })
    expect(job.permissions).toBeUndefined()
    expect(wf.concurrency).toEqual({ group: 'ci-allowance', 'cancel-in-progress': false })
  })
  it('the tripwire pair matches the scheduled peers: issues:write on the built-in token, schedule only, no environment, no allowance token', () => {
    expect(tripwire.needs).toBe('check')
    expect(tripwire.if).toBe("vars.OPS_HOST == 'true' && (failure() && !cancelled() && github.event_name == 'schedule')")
    expect(tripwire.permissions).toEqual({ contents: 'read', issues: 'write' })
    expect(tripwire.uses).toBe('./.github/workflows/broken-main-issue.yml')
    expect(tripwire.with.label).toBe('broken-main:ci-allowance')
    expect(tripwire.environment).toBeUndefined()
    expect(tripwire.secrets).toBeUndefined()
    expect(clearJob.needs).toBe('check')
    expect(clearJob.if).toBe("vars.OPS_HOST == 'true' && (success() && github.event_name == 'schedule')")
    expect(clearJob['runs-on']).toBe('ubuntu-latest')
    expect(clearJob.permissions).toEqual({ contents: 'read', issues: 'write' })
    expect(clearJob.environment).toBeUndefined()
    const act = clearJob.steps.find((s: Step) => s.uses === './.github/actions/clear-broken-main')!
    expect(act.with).toEqual({ label: 'broken-main:ci-allowance', token: '${{ github.token }}' })
    expect(act.with.label).toBe(tripwire.with.label)
    for (const j of [tripwire, clearJob]) expect(JSON.stringify(j)).not.toMatch(/secrets\.|CI_ALLOWANCE_TOKEN":/)
  })
  it('checks out only scripts/ without persisting credentials, and uses Node 24 without a cache', () => {
    const co = steps.find((s) => String(s.uses).startsWith('actions/checkout@'))!
    expect(co.with).toEqual({ 'sparse-checkout': 'scripts', 'persist-credentials': false })
    const node = steps.find((s) => String(s.uses).startsWith('actions/setup-node@'))!
    expect(node.with).toEqual({ 'node-version': 24 })
  })
  it('the token is the CI_ALLOWANCE_TOKEN secret, as GH_TOKEN in the environment-check and check step envs and nowhere else; no ${{ }} inside a script', () => {
    expect(checkStep.env?.GH_TOKEN).toBe('${{ secrets.CI_ALLOWANCE_TOKEN }}')
    expect(envStep.env?.GH_TOKEN).toBe('${{ secrets.CI_ALLOWANCE_TOKEN }}')
    expect(JSON.stringify(wf).match(/secrets\./g)).toHaveLength(2) // the two env lines, in the parsed workflow (comments are not parsed)
    for (const s of steps) {
      if (s !== checkStep && s !== envStep) expect(JSON.stringify(s), s.name ?? s.uses).not.toMatch(/secrets\./)
      expect(String(s.run ?? ''), s.name ?? s.uses).not.toContain('${{')
    }
    expect(JSON.stringify(wf)).not.toMatch(/set -x|--debug|xtrace/)
  })
  it('the environment check runs first (after checkout and Node), before the token is used by the tool, and reads no more than the repo name', () => {
    expect(steps.indexOf(envStep)).toBeGreaterThan(-1)
    expect(steps.indexOf(envStep)).toBeLessThan(steps.indexOf(checkStep))
    expect(envStep.run).toBe('node scripts/ci-allowance-env-check.mjs')
    expect(envStep.env).toEqual({ GH_TOKEN: '${{ secrets.CI_ALLOWANCE_TOKEN }}', REPO: '${{ github.repository }}' })
    expect(envStep.if).toBeUndefined() // a failed check stops the job (the allowance check does not run)
  })
  it('the check step has its own timeout below the job\'s, so a hang is a step FAILURE (a job timeout ends cancelled and the tripwire would never fire)', () => {
    expect(typeof checkStep['timeout-minutes']).toBe('number')
    expect(checkStep['timeout-minutes']).toBeLessThan(job['timeout-minutes'])
    expect(tripwire.if).toContain('failure()') // unchanged peer shape: it needs a failed (not cancelled) check
    expect(steps[steps.length - 1].if).toBe('always()') // the summary still runs after the timed-out step
  })
  it('every step of the check job has its own timeout and they add up to less than the job\'s, so no stall can end as a job timeout (cancelled: no tripwire)', () => {
    for (const s of steps) expect(typeof s['timeout-minutes'], s.name ?? s.uses).toBe('number')
    const sum = steps.reduce((n, s) => n + (s['timeout-minutes'] ?? 0), 0)
    expect(sum).toBeLessThan(job['timeout-minutes'])
    // the steps before the check each get a small limit, so the check cannot be squeezed out by slow earlier steps
    expect(steps.indexOf(checkStep)).toBeGreaterThan(1)
    expect(steps[steps.length - 1]['timeout-minutes']).toBeGreaterThan(0) // the always() summary counts in the sum
  })
  it('the summary step gets the environment check\'s failure kind from a step output, never the token', () => {
    const sum = steps[steps.length - 1]
    expect(sum.env?.CI_ALLOWANCE_ENVCHECK_KIND).toBe('${{ steps.envcheck.outputs.kind }}')
    expect(JSON.stringify(sum)).not.toMatch(/secrets\./)
  })
  it('the standby minutes written in the workflow equal the tool constant', () => {
    const nums = [...String(checkStep.run).matchAll(/--standby=(\d+)/g)].map((m) => Number(m[1]))
    expect(nums).toHaveLength(2)
    for (const n of nums) expect(n).toBe(BACKUP_STANDBY_MINUTES)
  })
  it('the summary step always runs, after the check, and writes to GITHUB_STEP_SUMMARY', () => {
    const sum = steps[steps.length - 1]
    expect(sum.if).toBe('always()')
    expect(sum.run).toContain('>> "$GITHUB_STEP_SUMMARY"')
    expect(steps.indexOf(sum)).toBeGreaterThan(steps.indexOf(checkStep))
  })
  it('is listed in REQUIRED_HOSTED so the runner policy keeps it off the managed runners', () => {
    expect(REQUIRED_HOSTED).toContainEqual({ file: 'ci-allowance.yml', job: 'check' })
  })
})

describe('the check step script (run for real with a stand-in for node)', () => {
  const run = (env: Record<string, string>, exit = 0) => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-allowance-wf-'))
    const argsFile = join(dir, 'args'), outFile = join(dir, 'github-output')
    writeFileSync(outFile, '')
    writeFileSync(join(dir, 'node'), `#!/bin/sh\nprintf '%s\\n' "$*" > "${argsFile}"\necho '{"ok":true,"action":"none"}'\nexit ${exit}\n`)
    chmodSync(join(dir, 'node'), 0o755)
    const r = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', String(checkStep.run)], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_OUTPUT: outFile, ...env },
    })
    let args = ''
    try { args = readFileSync(argsFile, 'utf8').trim() } catch { /* the tool was never called */ }
    return { status: r.status, stdout: r.stdout, args, output: readFileSync(outFile, 'utf8') }
  }
  it('fails with a clear error and never calls the tool when the token is empty', () => {
    const r = run({ GH_TOKEN: '', EVENT_NAME: 'schedule', APPLY_INPUT: '' })
    expect(r.status).toBe(1)
    expect(r.stdout).toMatch(/::error::CI_ALLOWANCE_TOKEN is empty.*ci-allowance environment/)
    expect(r.args).toBe('')
    expect(r.output).toContain('code=1')
    expect(r.output).toContain('started=false') // the summary then says the tool never started (not 'a dry run')
    expect(r.output).not.toContain('apply=false')
  })
  it('a scheduled run applies, in standby mode', () => {
    const r = run({ GH_TOKEN: 'x', EVENT_NAME: 'schedule', APPLY_INPUT: '' })
    expect(r.status).toBe(0)
    expect(r.args).toBe(`scripts/ci-allowance.mjs --apply --json --standby=${BACKUP_STANDBY_MINUTES}`)
    expect(r.output).toContain('apply=true')
  })
  it('a manual run is a dry run by default (apply input false or empty)', () => {
    for (const apply of ['false', '']) {
      const r = run({ GH_TOKEN: 'x', EVENT_NAME: 'workflow_dispatch', APPLY_INPUT: apply })
      expect(r.status).toBe(0)
      expect(r.args).toBe(`scripts/ci-allowance.mjs --json --standby=${BACKUP_STANDBY_MINUTES}`)
      expect(r.output).toContain('apply=false')
    }
  })
  it('a manual run with apply ticked applies', () => {
    const r = run({ GH_TOKEN: 'x', EVENT_NAME: 'workflow_dispatch', APPLY_INPUT: 'true' })
    expect(r.args).toBe(`scripts/ci-allowance.mjs --apply --json --standby=${BACKUP_STANDBY_MINUTES}`)
  })
  it('keeps the tool\'s exit code as the step result and records it', () => {
    const r = run({ GH_TOKEN: 'x', EVENT_NAME: 'schedule', APPLY_INPUT: '' }, 1)
    expect(r.status).toBe(1)
    expect(r.output).toContain('code=1')
    expect(r.stdout).toContain('"action":"none"') // the JSON line is echoed to the log
  })
})

describe('the environment check (ci-allowance-env.mjs)', () => {
  const goodEnv = { name: 'ci-allowance', deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } }
  const goodPolicies = { total_count: 1, branch_policies: [{ id: 1, name: 'main', type: 'branch' }] }
  it('passes only for custom policies, no protected-branches mode, and exactly one branch policy named main', () => {
    expect(checkEnvironmentPolicy(goodEnv, goodPolicies)).toEqual({ ok: true, problems: [] })
    // an older policy entry without a type is a branch policy
    expect(checkEnvironmentPolicy(goodEnv, { total_count: 1, branch_policies: [{ id: 1, name: 'main' }] }).ok).toBe(true)
  })
  it('fails when there is no rule at all', () => {
    const r = checkEnvironmentPolicy({ name: 'ci-allowance', deployment_branch_policy: null }, { total_count: 0, branch_policies: [] })
    expect(r.ok).toBe(false)
    expect(r.problems.join(' ')).toMatch(/no deployment-branch rule at all/)
    expect(r.problems.join(' ')).toMatch(/exactly one branch policy named "main" \(found 0/)
  })
  it('fails for protected-branches mode, or custom policies switched off', () => {
    expect(checkEnvironmentPolicy({ deployment_branch_policy: { protected_branches: true, custom_branch_policies: false } }, goodPolicies).problems).toHaveLength(2)
    expect(checkEnvironmentPolicy({ deployment_branch_policy: { protected_branches: false, custom_branch_policies: false } }, goodPolicies).problems).toEqual([expect.stringMatching(/custom_branch_policies is not true/)])
    expect(checkEnvironmentPolicy({ deployment_branch_policy: { protected_branches: true, custom_branch_policies: true } }, goodPolicies).problems).toEqual([expect.stringMatching(/protected_branches is not false/)])
  })
  it('fails for a wider, different, wildcard, tag or doubled policy list', () => {
    const wrong = (branch_policies: object[], total_count = branch_policies.length) => checkEnvironmentPolicy(goodEnv, { total_count, branch_policies })
    expect(wrong([{ name: 'main', type: 'branch' }, { name: 'release', type: 'branch' }]).ok).toBe(false)
    expect(wrong([{ name: 'master', type: 'branch' }]).ok).toBe(false)
    expect(wrong([{ name: '*', type: 'branch' }]).ok).toBe(false)
    expect(wrong([{ name: 'main*', type: 'branch' }]).ok).toBe(false)
    expect(wrong([{ name: 'main', type: 'tag' }]).ok).toBe(false)
    expect(wrong([{ name: 'main', type: 'branch' }], 2).ok).toBe(false) // more exist than were listed
    expect(wrong([]).ok).toBe(false)
  })
  it('fails when the answers are missing or malformed', () => {
    expect(checkEnvironmentPolicy(null, null).ok).toBe(false)
    expect(checkEnvironmentPolicy(goodEnv, {}).problems.join(' ')).toMatch(/could not be read/)
  })
  describe('where the secret sits (checkSecretPlacement)', () => {
    const ok200 = { status: 200, json: {} }
    const gone = { status: 404, json: { message: 'Not Found' } }
    const orgNone = { status: 200, json: { total_count: 1, secrets: [{ name: 'OTHER' }] } }
    it('passes for: environment secret 200, repository secret 404, no organisation secret of that name', () => {
      expect(checkSecretPlacement(ok200, gone, orgNone)).toEqual({ ok: true, problems: [] })
      expect(checkSecretPlacement(ok200, gone, { status: 200, json: { total_count: 0, secrets: [] } }).ok).toBe(true)
    })
    it('fails when the secret is missing from the environment (404) or cannot be confirmed (any other status)', () => {
      expect(checkSecretPlacement(gone, gone, orgNone).problems).toEqual([expect.stringMatching(/does not exist in the environment/)])
      for (const status of [403, 500, 401]) expect(checkSecretPlacement({ status, json: null }, gone, orgNone).problems).toEqual([expect.stringMatching(new RegExp(`could not confirm that the secret CI_ALLOWANCE_TOKEN is in the environment \\(HTTP ${status}\\)`))])
    })
    it('fails when a repository secret of the same name exists, or cannot be ruled out (any status but 404)', () => {
      expect(checkSecretPlacement(ok200, ok200, orgNone).problems).toEqual([expect.stringMatching(/REPOSITORY secret named CI_ALLOWANCE_TOKEN exists.*delete it/)])
      for (const status of [403, 500]) expect(checkSecretPlacement(ok200, { status, json: null }, orgNone).problems).toEqual([expect.stringMatching(new RegExp(`no repository secret CI_ALLOWANCE_TOKEN \\(HTTP ${status}\\)`))])
    })
    it('fails when an organisation secret of that name is visible, the list is truncated, or it cannot be read', () => {
      expect(checkSecretPlacement(ok200, gone, { status: 200, json: { total_count: 2, secrets: [{ name: 'OTHER' }, { name: 'CI_ALLOWANCE_TOKEN' }] } }).problems).toEqual([expect.stringMatching(/ORGANISATION secret named CI_ALLOWANCE_TOKEN/)])
      expect(checkSecretPlacement(ok200, gone, { status: 200, json: { total_count: 150, secrets: [{ name: 'OTHER' }] } }).problems).toEqual([expect.stringMatching(/longer than the page read/)])
      expect(checkSecretPlacement(ok200, gone, { status: 403, json: null }).problems).toEqual([expect.stringMatching(/could not read the organisation secrets.*HTTP 403/)])
      expect(checkSecretPlacement(ok200, gone, { status: 200, json: {} }).ok).toBe(false)
    })
    it('treats a missing answer as a failure, never a pass', () => {
      expect(checkSecretPlacement(undefined as never, undefined as never, undefined as never).problems).toHaveLength(3)
    })
  })
  describe('verifyEnvironment', () => {
    const answers = (over: Record<string, { status: number; json: object | null }> = {}) => (p: string) => {
      const base: Record<string, { status: number; json: object | null }> = {
        'repos/o/r/environments/ci-allowance': { status: 200, json: goodEnv },
        'repos/o/r/environments/ci-allowance/deployment-branch-policies?per_page=100': { status: 200, json: goodPolicies },
        'repos/o/r/environments/ci-allowance/secrets/CI_ALLOWANCE_TOKEN': { status: 200, json: { name: 'CI_ALLOWANCE_TOKEN' } },
        'repos/o/r/actions/secrets/CI_ALLOWANCE_TOKEN': { status: 404, json: { message: 'Not Found' } },
        'repos/o/r/actions/organization-secrets?per_page=100': { status: 200, json: { total_count: 0, secrets: [] } },
      }
      return { ...base, ...over }[p]
    }
    it('reads the five endpoints for the repo and passes for the intended setup', () => {
      const seen: string[] = []
      const get = answers()
      const r = verifyEnvironment((p: string) => { seen.push(p); return get(p) }, 'o/r')
      expect(r).toEqual({ ok: true, problems: [] })
      expect(seen).toEqual([
        'repos/o/r/environments/ci-allowance',
        'repos/o/r/environments/ci-allowance/deployment-branch-policies?per_page=100',
        'repos/o/r/environments/ci-allowance/secrets/CI_ALLOWANCE_TOKEN',
        'repos/o/r/actions/secrets/CI_ALLOWANCE_TOKEN',
        'repos/o/r/actions/organization-secrets?per_page=100',
      ])
    })
    it('reports a repository secret, an organisation secret and a rule problem together', () => {
      const r = verifyEnvironment(answers({
        'repos/o/r/environments/ci-allowance': { status: 200, json: { deployment_branch_policy: null } },
        'repos/o/r/actions/secrets/CI_ALLOWANCE_TOKEN': { status: 200, json: {} },
        'repos/o/r/actions/organization-secrets?per_page=100': { status: 200, json: { total_count: 1, secrets: [{ name: 'CI_ALLOWANCE_TOKEN' }] } },
      }), 'o/r')
      expect(r.ok).toBe(false)
      expect(r.problems.join(' | ')).toMatch(/no deployment-branch rule.*REPOSITORY secret.*ORGANISATION secret/)
    })
    it('maps a 401 on ANY of the five reads to a token problem (expired or revoked, rotate it), never to the environment', () => {
      const paths = [
        'repos/o/r/environments/ci-allowance',
        'repos/o/r/environments/ci-allowance/deployment-branch-policies?per_page=100',
        'repos/o/r/environments/ci-allowance/secrets/CI_ALLOWANCE_TOKEN',
        'repos/o/r/actions/secrets/CI_ALLOWANCE_TOKEN',
        'repos/o/r/actions/organization-secrets?per_page=100',
      ]
      for (const p of paths) {
        const r = verifyEnvironment(answers({ [p]: { status: 401, json: { message: 'Bad credentials' } } }), 'o/r')
        expect(r.ok, p).toBe(false)
        expect(r.kind, p).toBe('token')
        expect(r.problems, p).toHaveLength(1)
        expect(r.problems[0], p).toMatch(/the token was refused \(HTTP 401\): it is expired or revoked; rotate it.*"Rotation"/)
      }
    })
    it('maps 403/404 on the environment read to "the token cannot see the repository or environment"', () => {
      for (const status of [403, 404]) {
        const r = verifyEnvironment(answers({ 'repos/o/r/environments/ci-allowance': { status, json: null } }), 'o/r')
        expect(r.kind).toBe('access')
        expect(r.problems[0]).toMatch(/the token cannot see the repository or environment \(wrong account, missing repo scope, SSO\)/)
      }
    })
    it('gives each failure its kind: environment for a wrong setup or a bad policy read, unreadable for no answer', () => {
      expect(verifyEnvironment(answers({ 'repos/o/r/environments/ci-allowance': { status: 200, json: { deployment_branch_policy: null } } }), 'o/r').kind).toBe('environment')
      expect(verifyEnvironment(answers({ 'repos/o/r/environments/ci-allowance/deployment-branch-policies?per_page=100': { status: 404, json: null } }), 'o/r').kind).toBe('environment')
      expect(verifyEnvironment(() => { throw new Error('gh api failed (no HTTP answer)') }, 'o/r').kind).toBe('unreadable')
      expect(verifyEnvironment(answers(), 'o/r').kind).toBeUndefined()
    })
    const ALL_PATHS = [
      'repos/o/r/environments/ci-allowance',
      'repos/o/r/environments/ci-allowance/deployment-branch-policies?per_page=100',
      'repos/o/r/environments/ci-allowance/secrets/CI_ALLOWANCE_TOKEN',
      'repos/o/r/actions/secrets/CI_ALLOWANCE_TOKEN',
      'repos/o/r/actions/organization-secrets?per_page=100',
    ]
    it('maps a GitHub server error (500, 503) or HTTP 429 on ANY of the five reads to "busy", never to the environment or the token', () => {
      for (const status of [500, 502, 503, 429]) {
        for (const p of ALL_PATHS) {
          const r = verifyEnvironment(answers({ [p]: { status, json: null } }), 'o/r')
          expect(r.ok, `${status} ${p}`).toBe(false)
          expect(r.kind, `${status} ${p}`).toBe('busy')
          expect(r.problems, `${status} ${p}`).toHaveLength(1)
          expect(r.problems[0], `${status} ${p}`).toMatch(/GitHub is busy or rate-limited.*the next run retries.*answered HTTP \d{3}/)
          expect(r.problems[0], `${status} ${p}`).not.toMatch(/Fix the environment|cannot see the repository/)
        }
      }
    })
    it('maps a 403 that says "rate limit" (first read or a secret read), or whose x-ratelimit-remaining is 0, to "busy"', () => {
      for (const p of ALL_PATHS) {
        const byBody = verifyEnvironment(answers({ [p]: { status: 403, json: { message: 'API rate limit exceeded for user ID 1.' } } }), 'o/r')
        expect(byBody.kind, p).toBe('busy')
        const secondary = verifyEnvironment(answers({ [p]: { status: 403, json: { message: 'You have exceeded a secondary rate limit. Please wait.' } } }), 'o/r')
        expect(secondary.kind, p).toBe('busy')
      }
      const byHeader = (p: string) => (path: string) => (path === p ? { status: 403, json: { message: 'Forbidden' }, rateLimitRemaining: '0' } : answers()(path))
      for (const p of ALL_PATHS) expect(verifyEnvironment(byHeader(p), 'o/r').kind, p).toBe('busy')
    })
    it('a 403 that is NOT a rate limit keeps its meaning: access on the environment read, environment on a later read', () => {
      const first = verifyEnvironment(answers({ 'repos/o/r/environments/ci-allowance': { status: 403, json: { message: 'Resource not accessible by personal access token' } } }), 'o/r')
      expect(first.kind).toBe('access')
      const withBudget = (path: string) => (path === ALL_PATHS[0] ? { status: 403, json: { message: 'Forbidden' }, rateLimitRemaining: '4321' } : answers()(path))
      expect(verifyEnvironment(withBudget, 'o/r').kind).toBe('access')
      for (const p of ALL_PATHS.slice(1)) {
        const r = verifyEnvironment(answers({ [p]: { status: 403, json: { message: 'Forbidden' } } }), 'o/r')
        expect(r.kind, p).toBe('environment')
      }
    })
    it('reports a failed read of the environment or the policy list (non-200 or no answer) without throwing', () => {
      const bad = verifyEnvironment(() => { throw new Error('gh api failed (no HTTP answer)') }, 'o/r')
      expect(bad.ok).toBe(false)
      expect(bad.problems[0]).toMatch(/could not read the environment "ci-allowance": gh api failed \(no HTTP answer\)/)
      const denied = verifyEnvironment(answers({ 'repos/o/r/environments/ci-allowance': { status: 404, json: null } }), 'o/r')
      expect(denied.ok).toBe(false)
      expect(denied.problems[0]).toMatch(/gh api repos\/o\/r\/environments\/ci-allowance answered HTTP 404/)
    })
  })
})

describe('the environment-check step (scripts/ci-allowance-env-check.mjs, run for real with a stand-in for gh)', () => {
  type Ans = { status: number; body?: object; headers?: string }
  type Answers = { environment: Ans; policies: Ans; envSecret: Ans; repoSecret: Ans; orgSecrets: Ans; fail?: boolean; hang?: boolean }
  const good: Answers = {
    environment: { status: 200, body: { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } } },
    policies: { status: 200, body: { total_count: 1, branch_policies: [{ name: 'main', type: 'branch' }] } },
    envSecret: { status: 200, body: { name: 'CI_ALLOWANCE_TOKEN' } },
    repoSecret: { status: 404, body: { message: 'Not Found' } },
    orgSecrets: { status: 200, body: { total_count: 1, secrets: [{ name: 'OTHER' }] } },
  }
  // The stand-in answers like `gh api -i <path>`: a status line, a blank line, the body; exit 1 for a non-2xx status.
  const run = (env: Record<string, string>, answers: Partial<Answers> = {}) => {
    const a = { ...good, ...answers }
    const dir = mkdtempSync(join(tmpdir(), 'ci-allowance-env-'))
    for (const [name, ans] of Object.entries({ environment: a.environment, policies: a.policies, envSecret: a.envSecret, repoSecret: a.repoSecret, orgSecrets: a.orgSecrets })) {
      writeFileSync(join(dir, `${name}.status`), String(ans.status))
      writeFileSync(join(dir, `${name}.body`), JSON.stringify(ans.body ?? {}))
      writeFileSync(join(dir, `${name}.headers`), ans.headers ?? '')
    }
    const script = [
      '#!/bin/sh',
      '[ "$1" = api ] && [ "$2" = -i ] || exit 2',
      a.fail ? 'echo "gh: network down" >&2; exit 1' : '',
      a.hang ? 'exec sleep 20' : '',
      'case "$3" in',
      '  *deployment-branch-policies*) n=policies;;',
      '  *environments/ci-allowance/secrets/*) n=envSecret;;',
      '  *actions/secrets/*) n=repoSecret;;',
      '  *organization-secrets*) n=orgSecrets;;',
      '  *environments/ci-allowance) n=environment;;',
      '  *) exit 2;;',
      'esac',
      `s=$(cat "${dir}/$n.status")`,
      'printf "HTTP/2.0 %s X\\r\\nContent-Type: application/json\\r\\n" "$s"',
      `printf "%b" "$(cat "${dir}/$n.headers")"`,
      'printf "\\r\\n"',
      `cat "${dir}/$n.body"`,
      '[ "$s" -lt 400 ]',
      '',
    ].join('\n')
    writeFileSync(join(dir, 'gh'), script)
    chmodSync(join(dir, 'gh'), 0o755)
    const outFile = join(dir, 'github-output')
    writeFileSync(outFile, '')
    const r = spawnSync(process.execPath, [join(process.cwd(), 'scripts', 'ci-allowance-env-check.mjs')], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: outFile, ...env },
    })
    return { status: r.status, out: r.stdout + r.stderr, output: readFileSync(outFile, 'utf8') }
  }
  const TOKEN = 'secret-token-value'
  const withToken = { GH_TOKEN: TOKEN, REPO: 'o/r' }
  it('passes for an environment limited to main with the secret only there', () => {
    const r = run(withToken)
    expect(r.status).toBe(0)
    expect(r.out).toMatch(/limited to the branch main, and CI_ALLOWANCE_TOKEN is set only there/)
  })
  it('fails red with a clear message, never printing the token, when the rule is missing or wider than main', () => {
    const open = run(withToken, { environment: { status: 200, body: { deployment_branch_policy: null } }, policies: { status: 200, body: { total_count: 0, branch_policies: [] } } })
    expect(open.status).toBe(1)
    expect(open.out).toMatch(/::error::ci-allowance environment: the environment has no deployment-branch rule/)
    expect(open.out).toMatch(/allowance check did not run/)
    const wide = run(withToken, { policies: { status: 200, body: { total_count: 2, branch_policies: [{ name: 'main', type: 'branch' }, { name: '*', type: 'branch' }] } } })
    expect(wide.status).toBe(1)
    expect(wide.out).toMatch(/found 2: branch:main, branch:\*/)
    expect(open.out + wide.out).not.toContain(TOKEN)
  })
  it('fails red when the secret is also a REPOSITORY secret (200), or that cannot be ruled out (403)', () => {
    const repo = run(withToken, { repoSecret: { status: 200, body: { name: 'CI_ALLOWANCE_TOKEN' } } })
    expect(repo.status).toBe(1)
    expect(repo.out).toMatch(/::error::ci-allowance environment: a REPOSITORY secret named CI_ALLOWANCE_TOKEN exists/)
    const unsure = run(withToken, { repoSecret: { status: 403, body: { message: 'Forbidden' } } })
    expect(unsure.status).toBe(1)
    expect(unsure.out).toMatch(/could not confirm that there is no repository secret CI_ALLOWANCE_TOKEN \(HTTP 403\)/)
    expect(repo.out + unsure.out).not.toContain(TOKEN)
  })
  it('fails red when the secret is also an ORGANISATION secret, or the list cannot be read', () => {
    const org = run(withToken, { orgSecrets: { status: 200, body: { total_count: 2, secrets: [{ name: 'OTHER' }, { name: 'CI_ALLOWANCE_TOKEN' }] } } })
    expect(org.status).toBe(1)
    expect(org.out).toMatch(/ORGANISATION secret named CI_ALLOWANCE_TOKEN is visible/)
    const unreadable = run(withToken, { orgSecrets: { status: 403, body: { message: 'Forbidden' } } })
    expect(unreadable.status).toBe(1)
    expect(unreadable.out).toMatch(/could not read the organisation secrets.*HTTP 403/)
    expect(org.out + unreadable.out).not.toContain(TOKEN)
  })
  it('fails red when the secret is missing from the environment (404) or cannot be confirmed (an answer that is neither 200 nor 5xx/429, here 422)', () => {
    const missing = run(withToken, { envSecret: { status: 404, body: { message: 'Not Found' } } })
    expect(missing.status).toBe(1)
    expect(missing.out).toMatch(/secret CI_ALLOWANCE_TOKEN does not exist in the environment/)
    const unsure = run(withToken, { envSecret: { status: 422, body: {} } })
    expect(unsure.status).toBe(1)
    expect(unsure.out).toMatch(/could not confirm that the secret CI_ALLOWANCE_TOKEN is in the environment \(HTTP 422\)/)
  })
  it('a GitHub 503 or a rate-limited 403 (message or x-ratelimit-remaining: 0 header) writes kind=busy and says the next run retries, never "fix the environment"', () => {
    for (const ans of [
      { policies: { status: 503, body: {} } },
      { envSecret: { status: 500, body: {} } },
      { environment: { status: 429, body: {} } },
      { repoSecret: { status: 403, body: { message: 'API rate limit exceeded' } } },
      { orgSecrets: { status: 403, body: { message: 'Forbidden' }, headers: 'X-RateLimit-Remaining: 0\r\n' } },
    ]) {
      const r = run(withToken, ans)
      expect(r.status, JSON.stringify(ans)).toBe(1)
      expect(r.output, JSON.stringify(ans)).toBe('kind=busy\n')
      expect(r.out, JSON.stringify(ans)).toMatch(/GitHub is busy or rate-limited.*the next run retries/)
      expect(r.out, JSON.stringify(ans)).not.toMatch(/Fix the environment first|cannot reach this repository/)
      expect(r.out).not.toContain(TOKEN)
    }
    // a plain 403 on a later read is not a rate limit
    const plain = run(withToken, { orgSecrets: { status: 403, body: { message: 'Forbidden' }, headers: 'X-RateLimit-Remaining: 4000\r\n' } })
    expect(plain.output).toBe('kind=environment\n')
  })
  it('fails red when the environment cannot be read (a token that cannot read it must not pass silently)', () => {
    const denied = run(withToken, { environment: { status: 404, body: { message: 'Not Found' } } })
    expect(denied.status).toBe(1)
    expect(denied.out).toMatch(/could not read the environment "ci-allowance".*answered HTTP 404/)
    const down = run(withToken, { fail: true })
    expect(down.status).toBe(1)
    expect(down.out).toMatch(/could not read the environment "ci-allowance".*network down/)
    expect(denied.out + down.out).not.toContain(TOKEN)
  })
  it('an expired or revoked token (401 on every read) is a TOKEN problem: names rotation, no "fix the environment", kind=token, no token printed', () => {
    const dead = { status: 401, body: { message: 'Bad credentials' } }
    const r = run(withToken, { environment: dead, policies: dead, envSecret: dead, repoSecret: dead, orgSecrets: dead })
    expect(r.status).toBe(1)
    expect(r.out).toMatch(/::error::ci-allowance environment: could not read the environment "ci-allowance": the token was refused \(HTTP 401\): it is expired or revoked; rotate it/)
    expect(r.out).toMatch(/"Rotation"/)
    expect(r.out).not.toMatch(/Fix the environment first/)
    expect(r.output).toBe('kind=token\n')
    expect(r.out).not.toContain(TOKEN)
    // a 401 on a later read alone (the first two answered) is the same problem
    const late = run(withToken, { orgSecrets: dead })
    expect(late.output).toBe('kind=token\n')
    expect(late.out).not.toMatch(/Fix the environment first/)
  })
  it('a 403/404 on the environment read says the token cannot see the repository or environment, not "fix the environment"', () => {
    for (const status of [403, 404]) {
      const r = run(withToken, { environment: { status, body: { message: 'x' } } })
      expect(r.status).toBe(1)
      expect(r.out).toMatch(new RegExp(`could not read the environment "ci-allowance": the token cannot see the repository or environment \\(wrong account, missing repo scope, SSO\\).*answered HTTP ${status}`))
      expect(r.out).not.toMatch(/Fix the environment first/)
      expect(r.output).toBe('kind=access\n')
      expect(r.out).not.toContain(TOKEN)
    }
  })
  it('a wrong setup writes kind=environment and keeps the "fix the environment" pointer', () => {
    const r = run(withToken, { repoSecret: { status: 200, body: {} } })
    expect(r.output).toBe('kind=environment\n')
    expect(r.out).toMatch(/Fix the environment first/)
  })
  it('a stalled gh call is killed after the per-call limit and becomes a named failure (kind=unreadable), not a hang', () => {
    const started = Date.now()
    const r = run({ ...withToken, CI_ALLOWANCE_CALL_TIMEOUT_MS: '400' }, { hang: true })
    expect(Date.now() - started).toBeLessThan(15_000)
    expect(r.status).toBe(1)
    expect(r.out).toMatch(/could not read the environment "ci-allowance": gh api repos\/o\/r\/environments\/ci-allowance timed out after 0 seconds/)
    expect(r.output).toBe('kind=unreadable\n')
    expect(r.out).not.toMatch(/Fix the environment first/)
    expect(r.out).not.toContain(TOKEN)
  })
  it('skips an empty token (the allowance check reports it) and refuses a malformed REPO', () => {
    expect(run({ GH_TOKEN: '', REPO: 'o/r' }).status).toBe(0)
    expect(run({ GH_TOKEN: 'x', REPO: 'not a repo' }).status).toBe(1)
  })
})

describe('summaryMarkdown', () => {
  const base = {
    ok: true, action: 'none', applied: false, usedUsd: 262.5, includedUsd: 300, pct: 87.5, perDayUsd: 17.5, projectedExhaustion: '2026-11-18',
    ubicloudConnected: true, held: null, issue: null, notify: '', standby: null, heartbeat: null,
  }
  it('says what the figures show, the standby state, usage, projection and connection in plain words', () => {
    const md = summaryMarkdown({ ...base, standby: { fresh: true, ageMin: 45, thresholdMin: 200, reason: 'x', heartbeatAt: 'y' } }, { exitCode: 0, apply: true })
    expect(md).toMatch(/finished normally/)
    expect(md).toMatch(/Nothing to do/)
    expect(md).toMatch(/stood by.*45 minutes ago.*limit is 200.*changed nothing/)
    expect(md).toMatch(/\$262\.5 of \$300 \(87\.5%\)/)
    expect(md).toMatch(/\$17\.5/)
    expect(md).toMatch(/2026-11-18/)
    expect(md).toMatch(/Ubicloud app connected:\*\* yes/)
  })
  it('a quiet Mac: says the backup acted (or would, on a dry run), with the issue, hold and notice', () => {
    const standby = { fresh: false, ageMin: null, thresholdMin: 200, reason: 'no heartbeat recorded', heartbeatAt: null }
    const acted = summaryMarkdown({ ...base, action: 'switch-to-ubicloud', applied: true, issue: 123, held: 'held by #9', notify: 'CI moved\nto Ubicloud', standby }, { exitCode: 0, apply: true })
    expect(acted).toMatch(/gone quiet \(no heartbeat recorded\).*acted as the backup/)
    expect(acted).toMatch(/Changes made:\*\* yes/)
    expect(acted).toMatch(/Issue:\*\* #123/)
    expect(acted).toMatch(/Hold:\*\* held by #9/)
    expect(acted).toMatch(/Notice:\*\* CI moved to Ubicloud/)
    expect(summaryMarkdown({ ...base, standby }, { exitCode: 0, apply: false })).toMatch(/would act \(it is a dry run/)
  })
  it('a failed check says so', () => {
    expect(summaryMarkdown({ ...base, ok: false }, { exitCode: 1 })).toMatch(/FAILED/)
    expect(summaryMarkdown({ ...base, ok: false }, { exitCode: 0 })).toMatch(/FAILED/) // ok:false alone is a failure
  })
  it('a missing result never claims that nothing changed; it says what to inspect (a dry run is read-only)', () => {
    const none = summaryMarkdown(null, { exitCode: 1 })
    expect(none).toMatch(/did not produce a result.*exit code 1/)
    expect(none).toMatch(/CI_ALLOWANCE_TOKEN/)
    expect(none).not.toMatch(/Nothing was changed/)
    expect(none).toMatch(/cannot prove that nothing was changed/)
    expect(none).toMatch(/CI_RUNNER_\*/)
    expect(none).toMatch(/ci-allowance:credit/)
    expect(none).not.toMatch(/ci-allowance:previous|ci-allowance:switched/)
    expect(summaryMarkdown(null, { exitCode: 1, apply: false })).toMatch(/dry run, which does not write/)
    expect(summaryMarkdown(null, { exitCode: 1, apply: false })).not.toMatch(/cannot prove/)
  })
  it('a switch that failed part-way (applied false, ok false) says changes may be partly made and what to inspect', () => {
    // the state the runner tests produce with failSet = 'CI_RUNNER_DB': CHECKS and LIGHT already written, the DB write failed
    const partial = { ...base, ok: false, action: 'switch-to-ubicloud', applied: false, issue: null, notify: 'CI allowance: switch-to-ubicloud FAILED part-way', standby: { fresh: false, ageMin: null, thresholdMin: 200, reason: 'no heartbeat recorded', heartbeatAt: null } }
    for (const apply of [true, null]) {
      const md = summaryMarkdown(partial, { exitCode: 1, apply })
      expect(md).toMatch(/FAILED/)
      expect(md).toMatch(/Changes made:\*\* \*\*unknown, possibly part of them/)
      expect(md).not.toMatch(/Changes made:\*\* none/)
      expect(md).toMatch(/CI_RUNNER_\*/)
      expect(md).toMatch(/ci-allowance:credit/)
      expect(md).not.toMatch(/ci-allowance:previous|ci-allowance:switched/)
      expect(md).toMatch(/README\.md/)
    }
    // a dry run writes nothing, even when it fails
    expect(summaryMarkdown(partial, { exitCode: 1, apply: false })).toMatch(/Changes made:\*\* none/)
  })
  it('names the phase: an apply-phase failure keeps "unknown"; a missing phase stays conservative too', () => {
    const apply = { ...base, ok: false, action: 'switch-to-ubicloud', phase: 'apply', notify: 'CI allowance: switch-to-ubicloud FAILED part-way' }
    expect(summaryMarkdown(apply, { exitCode: 1, apply: true })).toMatch(/Changes made:\*\* \*\*unknown, possibly part of them/)
    expect(summaryMarkdown({ ...apply, phase: undefined }, { exitCode: 1, apply: true })).toMatch(/Changes made:\*\* \*\*unknown, possibly part of them/)
  })
  it('a failed LOOKUP (the expired-token shape) says none: the check failed before it changed anything, consistent with the notice', () => {
    // what the tool prints for a scheduled run whose `gh api user` failed: fail() in ci-allowance-run.mjs
    const expired = { ...base, ok: false, action: 'none', applied: false, standby: null, phase: 'lookup', usedUsd: null, includedUsd: 300, pct: null, perDayUsd: null, projectedExhaustion: null, ubicloudConnected: null, notify: 'CI allowance check failed — nothing was changed: gh user lookup failed (HTTP 401)' }
    const md = summaryMarkdown(expired, { exitCode: 1, apply: true })
    expect(md).toMatch(/FAILED/)
    expect(md).toMatch(/Changes made:\*\* none \(the check failed before it changed anything\)/)
    expect(md).not.toMatch(/possibly part of them/)
    expect(md).toMatch(/Backup state:\*\* unknown\. The check failed before it read the Mac's last check time/)
    expect(md).toMatch(/Notice:\*\* CI allowance check failed — nothing was changed/)
  })
  it('an empty token on a scheduled run says the tool never started, not "a dry run"', () => {
    const md = summaryMarkdown(null, { exitCode: 1, apply: null, toolStarted: false })
    expect(md).toMatch(/stopped before the tool started.*secret is empty/)
    expect(md).toMatch(/Nothing was changed by this run: the tool never started/)
    expect(md).not.toMatch(/dry run|cannot prove/)
    // even if the apply output were still false, the never-started text wins
    expect(summaryMarkdown(null, { exitCode: 1, apply: false, toolStarted: false })).not.toMatch(/dry run/)
  })
  it('keeps "none" only for a successful run that did not apply, and "yes" when it applied', () => {
    expect(summaryMarkdown(base, { exitCode: 0, apply: true })).toMatch(/Changes made:\*\* none/)
    expect(summaryMarkdown({ ...base, applied: true }, { exitCode: 0, apply: true })).toMatch(/Changes made:\*\* yes/)
  })
  it('when the check step never started (an earlier step failed) it says so, and that nothing was changed', () => {
    const md = summaryMarkdown(null, { exitCode: null, checkRan: false })
    expect(md).toMatch(/did not run.*earlier step/)
    expect(md).toMatch(/Nothing was changed by this run: the tool never started/)
    expect(md).not.toMatch(/cannot prove/)
  })
  it('when the check did not run, the text names the real cause from the environment check, and both causes when it is unknown', () => {
    const token = summaryMarkdown(null, { checkRan: false, envCheckKind: 'token' })
    expect(token).toMatch(/refused the \`CI_ALLOWANCE_TOKEN\` token\*\* \(HTTP 401\).*expired or revoked.*"Rotation"/)
    expect(token).not.toMatch(/not limited to the branch main/)
    const access = summaryMarkdown(null, { checkRan: false, envCheckKind: 'access' })
    expect(access).toMatch(/cannot see this repository or the \`ci-allowance\` environment.*SSO/)
    const env = summaryMarkdown(null, { checkRan: false, envCheckKind: 'environment' })
    expect(env).toMatch(/environment or the secret placement wrong/)
    expect(env).not.toMatch(/expired or revoked/)
    expect(summaryMarkdown(null, { checkRan: false, envCheckKind: 'unreadable' })).toMatch(/no answer from GitHub/)
    const busy = summaryMarkdown(null, { checkRan: false, envCheckKind: 'busy' })
    expect(busy).toMatch(/server error or a rate-limit answer from GitHub.*next scheduled run retries/)
    expect(busy).not.toMatch(/expired or revoked|placement wrong|cannot see this repository/)
    for (const kind of [null, undefined, '', 'something-new']) {
      const unknown = summaryMarkdown(null, { checkRan: false, envCheckKind: kind as never })
      expect(unknown, String(kind)).toMatch(/token was refused \(expired or revoked.*"Rotation"\).*environment or the secret placement is wrong/)
    }
    for (const kind of ['token', 'access', 'environment', 'unreadable', 'busy', null]) {
      expect(summaryMarkdown(null, { checkRan: false, envCheckKind: kind }), String(kind)).toMatch(/Nothing was changed by this run: the tool never started/)
    }
  })
  it('a failed lookup (standby null, ok false, exit 1) does not say "not a standby run"', () => {
    const md = summaryMarkdown({ ...base, ok: false, standby: null, action: undefined }, { exitCode: 1, apply: true })
    expect(md).toMatch(/Backup state:\*\* unknown\. The check failed before it read the Mac's last check time/)
    expect(md).not.toMatch(/not a standby run/)
    // a successful result without standby keeps the old wording
    expect(summaryMarkdown({ ...base, standby: null }, { exitCode: 0 })).toMatch(/not a standby run/)
  })
  it('handles an unknown action and absent figures without throwing', () => {
    expect(() => summaryMarkdown({ action: 'new-thing' }, { exitCode: 0 })).not.toThrow()
    expect(summaryMarkdown({ action: 'new-thing' }, { exitCode: 0 })).toMatch(/new-thing/)
  })
})

describe('summaryMarkdown — the credit watch', () => {
  const r = { ok: true, action: 'none', applied: true, usedUsd: 312.5, includedUsd: 300, pct: 104.17, perDayUsd: 35.43, projectedExhaustion: '2026-11-12', ubicloudConnected: true, notify: '', standby: null, heartbeat: null }
  it('renders the credit action with its issue and what is billed beyond the credit; an unknown or old action still renders', () => {
    const md = summaryMarkdown({ ...r, creditAction: 'warn-credit', creditIssue: 7, cashUsd: 12.5, retired: [2213] }, { exitCode: 0 })
    expect(md).toMatch(/Credit:\*\* warn \(#7\)/)
    expect(md).toMatch(/Billed beyond the credit:\*\* \$12\.5/)
    expect(md).toMatch(/Retired old issue\(s\):\*\* #2213/)
    // billed cash with counted usage under the credit must not read "not this month" next to the bill
    const uncounted = summaryMarkdown({ ...r, usedUsd: 0, pct: 0, perDayUsd: 0, projectedExhaustion: null, creditAction: 'warn-credit', cashUsd: 10 }, { exitCode: 0 })
    expect(uncounted).toMatch(/Projected exhaustion:\*\* already billed/)
    expect(uncounted).not.toMatch(/not this month/)
    // the cause is only named when a public repo was actually left out; "GitHub does not bill them" contradicts the bill
    expect(uncounted).not.toMatch(/public now|was not counted/)
    const withPublic = summaryMarkdown({ ...r, usedUsd: 0, pct: 0, perDayUsd: 0, projectedExhaustion: null, creditAction: 'warn-credit', cashUsd: 10, excludedUsd: 310, excludedRepos: ['claude-pipeline/claude-pipeline'] }, { exitCode: 0 })
    expect(withPublic).toMatch(/Projected exhaustion:\*\* already billed beyond the credit this month \(a repo that is public now may have been private earlier this month, which is not visible in these figures: check the billing page\)/)
    expect(withPublic).toMatch(/Public repos left out of the figures:\*\* claude-pipeline\/claude-pipeline \(\$310\)/)
    expect(withPublic).not.toMatch(/GitHub does not bill them/)
    // with no cash billed the suffix stays
    expect(summaryMarkdown({ ...r, usedUsd: 280, cashUsd: 0, creditAction: 'none', excludedUsd: 84.85, excludedRepos: ['claude-pipeline/claude-pipeline'] }, { exitCode: 0 })).toMatch(/\(\$84\.85; GitHub does not bill them\)/)
    expect(summaryMarkdown({ ...r, creditAction: 'refresh-credit', creditIssue: 7, cashUsd: 0 }, { exitCode: 0 })).toMatch(/Credit:\*\* refresh \(#7\)/)
    expect(summaryMarkdown({ ...r, creditAction: 'none', creditIssue: null }, { exitCode: 0 })).toMatch(/Credit:\*\* none\n/)
    expect(() => summaryMarkdown({ ...r, creditAction: 'brand-new' }, { exitCode: 0 })).not.toThrow()
    expect(summaryMarkdown({ ...r, creditAction: 'brand-new' }, { exitCode: 0 })).toMatch(/Credit:\*\* brand-new/)
  })
  it('never renders the removed "Why the switch is due" lines, even for an old result that still carries switchReason', () => {
    expect(summaryMarkdown({ ...r, action: 'switch-to-ubicloud', switchReason: 'projected', hoursToExhaustion: 35.2 }, { exitCode: 0 })).not.toMatch(/Why the switch is due/)
    expect(summaryMarkdown({ ...r, action: 'switch-to-ubicloud', switchReason: 'threshold' }, { exitCode: 0 })).not.toMatch(/Why the switch is due/)
  })
  it('the runner actions read as the watchdog, not the old switch', () => {
    expect(summaryMarkdown({ ...r, action: 'switch-to-ubicloud' }, { exitCode: 0 })).toMatch(/Move runner groups found on GitHub-hosted back to Ubicloud/)
    expect(summaryMarkdown({ ...r, action: 'blocked-not-connected' }, { exitCode: 0 })).toMatch(/Could not move groups back to Ubicloud \(the app is not connected\)/)
  })
})
