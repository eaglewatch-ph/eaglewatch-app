// Structural guard for .github/workflows/prod-smoke.yml. Nothing else reads this file's shape, and
// every property below is one a silent edit would turn into a missed alert, a secret leak or an
// injection: the deployment_status filter, the serialized writers, the RED/GREEN job conditions,
// least-privilege permissions, "main's code only", and "no event value inside a `run:`".
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseYaml } from '../pipeline/lib/yaml.mjs'
import { CONFIRMED_DOWN_STEP_NAME, RATE_LIMITED_STEP_NAME } from '../lib/prod-smoke-blind.mjs'

const FILE = join(process.cwd(), '.github', 'workflows', 'prod-smoke.yml')
const text = readFileSync(FILE, 'utf8')
const doc = parseYaml(text) as any
const jobs = doc.jobs as Record<string, any>
const norm = (s: string) => String(s).replace(/\s+/g, ' ').trim()

// An inconclusive run (production answered 429, so nothing was verified) is neither red nor green: no issue, no push.
// A crashed job has EMPTY outputs, so `inconclusive != 'true'` is still true for it and it still flags.
const NOT_CANCELLED_NOT_SKIPPED =
  "always() && needs.smoke.result != 'cancelled' && needs.smoke.result != 'skipped' && needs.smoke.outputs.clear != 'true' && needs.smoke.outputs.inconclusive != 'true' && needs.smoke.outputs.outcome != 'backend-down'"
// notify = the red rule (backend-down is silent, owner decision 2026-11-16) OR a streak alert (blind, or backend-down: the streak reached the threshold)
const RED_RULE = "needs.smoke.outputs.clear != 'true' && needs.smoke.outputs.inconclusive != 'true' && needs.smoke.outputs.outcome != 'backend-down'"
const BLIND_ALERT = "needs.blind.result == 'success' && needs.blind.outputs.alert == 'true'"
// the canary found the Supabase probe misconfigured (issue 2125): a third way into notify, whatever the outcome
const BACKEND_DOWN_ALERT = "needs.backend-down-streak.result == 'success' && needs.backend-down-streak.outputs.alert == 'true'"
const PROBE_MISCONFIGURED = "needs.smoke.outputs.probe_misconfigured == 'true'"

describe('prod-smoke.yml', () => {
  it('parses and has exactly the eleven jobs', () => {
    expect(Object.keys(jobs).sort()).toEqual(['backend-down-streak', 'blind', 'clear', 'clear-backend-down', 'clear-blind', 'dispatch', 'flag', 'flag-backend-down', 'flag-blind', 'notify', 'smoke'])
    expect(doc.name).toBe('Production smoke')
  })

  it('triggers: deployment_status, daily schedule (06:23 Manila), dispatch with an optional numeric pr', () => {
    expect(Object.keys(doc.on).sort()).toEqual(['deployment_status', 'schedule', 'workflow_dispatch'])
    expect(doc.on.schedule).toEqual([{ cron: '23 22 * * *' }])
    expect(doc.on.workflow_dispatch.inputs.pr).toMatchObject({ type: 'number', required: false })
    // the deployment_status dispatcher hands the deployment over as a string input (validated in the dispatched run)
    expect(doc.on.workflow_dispatch.inputs.deployment_id).toMatchObject({ type: 'string', required: false })
  })

  it('serializes writers with a non-cancelling concurrency group', () => {
    expect(Object.keys(doc.concurrency).sort()).toEqual(['cancel-in-progress', 'group'])
    expect(doc.concurrency['cancel-in-progress']).toBe(false)
  })

  // GitHub keeps ONE pending run per group, so a deployment_status (Preview, in-progress, non-vercel, or the Production
  // one the dispatch job only forwards) must never share the group the checking runs use: it would replace a pending
  // run that does the checking (10-28, #1544). The group expression is evaluated for real (a tiny GitHub-expression ->
  // JS translation) over event payloads.
  describe('concurrency group: deployment_status events never share the checking group', () => {
    const groupExpr = String(doc.concurrency.group)
    const evalGroup = (github: Record<string, unknown>): string => {
      const m = norm(groupExpr).match(/^\$\{\{ (.*) \}\}$/)
      expect(m, 'group must be a single ${{ }} expression').not.toBeNull()
      const js = m![1]
        .replace(/contains\(fromJSON\(('[^']*')\), ([\w.]+)\)/g, '(JSON.parse($1).includes($2))')
        .replace(/format\('([^']*)\{0\}', ([\w.]+)\)/g, "('$1' + $2)")
        .replace(/==/g, '===')
        .replace(/!=(?!=)/g, '!==')
      return new Function('github', `return (${js})`)(github) as string
    }
    const deploy = (environment: string, state: string, login = 'vercel[bot]') => ({
      event_name: 'deployment_status',
      run_id: 777,
      event: { deployment: { environment }, deployment_status: { state, creator: { login } } },
    })
    const OWN = 'prod-smoke-dispatch-777'

    it('every deployment_status (Production or not) gets a per-run group, so none can replace a pending checking run', () => {
      for (const state of ['success', 'failure', 'error', 'pending', 'in_progress']) expect(evalGroup(deploy('Production', state))).toBe(OWN)
      expect(evalGroup(deploy('Preview', 'success'))).toBe(OWN)
      expect(evalGroup(deploy('Production', 'success', 'someone-else'))).toBe(OWN)
      expect(evalGroup(deploy('prod-smoke', 'success', 'github-actions[bot]'))).toBe(OWN)
    })

    it('schedule and dispatch (the runs that reconcile) share the one prod-smoke group', () => {
      expect(evalGroup({ event_name: 'schedule', run_id: 777 })).toBe('prod-smoke')
      expect(evalGroup({ event_name: 'workflow_dispatch', run_id: 777 })).toBe('prod-smoke')
    })
  })

  it('defaults workflow permissions to none', () => {
    expect(doc.permissions).toEqual({})
  })

  it('dispatch: deployment_status filter is exactly Production + vercel[bot] + terminal state; smoke never runs on that event', () => {
    expect(norm(jobs.dispatch.if)).toBe(
      norm(`github.event_name == 'deployment_status' && github.event.deployment.environment == 'Production'
        && github.event.deployment_status.creator.login == 'vercel[bot]'
        && contains(fromJSON('["success","failure","error"]'), github.event.deployment_status.state)`),
    )
    expect(norm(jobs.smoke.if)).toBe("github.event_name != 'deployment_status'")
    expect(jobs.smoke['runs-on']).toBe('ubuntu-latest')
    expect(jobs.smoke['timeout-minutes']).toBe(20)
    // issues: read only for the open-alert lookup (GET issues?labels=prod-smoke-failed); comments go through pull-requests: write
    expect(jobs.smoke.permissions).toEqual({ contents: 'read', deployments: 'read', issues: 'read', 'pull-requests': 'write' })
    expect(Object.keys(jobs.smoke.outputs).sort()).toEqual(['alert_open', 'backend_down_open', 'blind_open', 'clear', 'detail', 'inconclusive', 'outcome', 'probe_misconfigured', 'summary'])
    expect(jobs.smoke.outputs.probe_misconfigured).toBe('${{ steps.report.outputs.probe_misconfigured }}')
    expect(jobs.smoke.outputs.inconclusive).toBe('${{ steps.report.outputs.inconclusive }}')
    expect(jobs.smoke.outputs.alert_open).toBe('${{ steps.report.outputs.alert_open }}')
    expect(jobs.smoke.outputs.blind_open).toBe('${{ steps.report.outputs.blind_open }}')
    expect(jobs.smoke.outputs.backend_down_open).toBe('${{ steps.report.outputs.backend_down_open }}')
  })

  it('flag + notify fire on any non-green smoke that actually ran; clear only on a green success with an alert issue open', () => {
    expect(norm(jobs.flag.if)).toBe(NOT_CANCELLED_NOT_SKIPPED)
    // notify's red rule excludes backend-down; the blind alert and a misconfigured probe are two more ways in
    expect(norm(jobs.notify.if)).toBe(
      norm(`always() && needs.smoke.result != 'cancelled' && needs.smoke.result != 'skipped'
        && ((${RED_RULE}) || (${BLIND_ALERT}) || (${BACKEND_DOWN_ALERT}) || ${PROBE_MISCONFIGURED})`),
    )
    // a green run with no open prod-smoke-failed issue boots no runner at all (alert_open defaults to true when unknown)
    expect(norm(jobs.clear.if)).toBe(
      "success() && needs.smoke.result == 'success' && needs.smoke.outputs.clear == 'true' && needs.smoke.outputs.alert_open == 'true'",
    )
    for (const id of ['flag', 'clear']) expect(jobs[id].needs).toBe('smoke')
    expect(jobs.notify.needs).toEqual(['smoke', 'blind', 'backend-down-streak'])
  })

  it('a backend-down run is silent: no issue, no push, and it does not clear an open alert (#2055, owner decision 2026-11-16)', () => {
    // A Supabase outage is not this deployment's fault: no prod-smoke-failed issue. A crashed job has an EMPTY
    // outcome, so `!= 'backend-down'` is still true for it and it still flags.
    expect(norm(jobs.flag.if)).toContain("needs.smoke.outputs.outcome != 'backend-down'")
    // no push either: the exclusion sits INSIDE the red branch's parentheses, so the blind alert branch is untouched
    expect(norm(jobs.notify.if)).toContain(`(${RED_RULE})`)
    expect(norm(jobs.notify.if).match(/outcome != 'backend-down'/g)).toHaveLength(1)
    expect(norm(jobs.notify.if)).toContain(`|| (${BLIND_ALERT})`)
    // ... and so is the streak alert branch (a single backend-down run is silent, a streak is not)
    expect(norm(jobs.notify.if)).toContain(`|| (${BACKEND_DOWN_ALERT})`)
    // the header and the comment above the job say so
    expect(text).toMatch(/SILENT/)
    // clear keys on `clear == 'true'`, which a backend-down (unhealthy) run never sets
    expect(norm(jobs.clear.if)).not.toContain('backend-down')
    expect(norm(jobs.clear.if)).toContain("needs.smoke.outputs.clear == 'true'")
    expect(text).toMatch(/BACKEND DOWN/)
  })

  it('an inconclusive run neither flags nor notifies, and does not clear an open alert', () => {
    expect(norm(jobs.flag.if)).toContain("needs.smoke.outputs.inconclusive != 'true'")
    // notify's red rule excludes it too; only the blind alert (a streak, not one run) lets an inconclusive run through
    expect(norm(jobs.notify.if)).toContain(`(${RED_RULE})`)
    // clear keys on the reconciler's own `clear` output, which is false for an unverified run
    expect(norm(jobs.clear.if)).not.toContain('inconclusive')
    expect(norm(jobs.clear.if)).toContain("needs.smoke.outputs.clear == 'true'")
    // the header explains the 429 rule, the first-run baseline and the per-run cap
    expect(text).toMatch(/429/)
    expect(text).toMatch(/baseline/i)
    expect(text).toMatch(/at most 5 comments per run/)
  })

  it('least-privilege permissions per job', () => {
    expect(jobs.flag.permissions).toEqual({ contents: 'read', issues: 'write' })
    expect(jobs.clear.permissions).toEqual({ contents: 'read', issues: 'write' })
    expect(jobs.notify.permissions).toEqual({})
    expect(jobs.blind.permissions).toEqual({ actions: 'read', contents: 'read' })
    expect(jobs['flag-blind'].permissions).toEqual({ contents: 'read', issues: 'write' })
    expect(jobs['clear-blind'].permissions).toEqual({ contents: 'read', issues: 'write' })
    // the backend-down streak is built the same way: only its counting job reads actions
    expect(jobs['backend-down-streak'].permissions).toEqual({ actions: 'read', contents: 'read' })
    expect(jobs['flag-backend-down'].permissions).toEqual({ contents: 'read', issues: 'write' })
    expect(jobs['clear-backend-down'].permissions).toEqual({ contents: 'read', issues: 'write' })
    const readers = Object.entries(jobs).filter(([, j]: [string, any]) => j.permissions?.actions === 'read').map(([id]) => id).sort()
    expect(readers).toEqual(['backend-down-streak', 'blind'])
    // the only actions: write is the secretless dispatcher, and it grants nothing else
    const writers = Object.entries(jobs).filter(([, j]: [string, any]) => j.permissions?.actions === 'write').map(([id]) => id)
    expect(writers).toEqual(['dispatch'])
    expect(jobs.dispatch.permissions).toEqual({ actions: 'write' })
    // the smoke job's grants are unchanged by the blind alert: it still cannot write issues or read actions
    expect(jobs.smoke.permissions).toEqual({ contents: 'read', deployments: 'read', issues: 'read', 'pull-requests': 'write' })
  })

  it('flag calls broken-main-issue.yml with the prod-smoke-failed label and the smoke outputs', () => {
    expect(jobs.flag.uses).toBe('./.github/workflows/broken-main-issue.yml')
    expect(jobs.flag.with.label).toBe('prod-smoke-failed')
    expect(jobs.flag.with.summary).toContain('needs.smoke.outputs.summary')
    expect(jobs.flag.with.detail).toContain('needs.smoke.outputs.detail')
    expect(jobs.flag.with.detail).toContain('github.run_id')
    // Only inputs the callee declares.
    const callee = parseYaml(readFileSync(join(process.cwd(), '.github/workflows/broken-main-issue.yml'), 'utf8')) as any
    for (const k of Object.keys(jobs.flag.with)) expect(Object.keys(callee.on.workflow_call.inputs)).toContain(k)
  })

  it('clear uses the clear-broken-main action with the same label and the job token', () => {
    const step = jobs.clear.steps.find((s: any) => s.uses === './.github/actions/clear-broken-main')
    expect(step.with).toEqual({ label: 'prod-smoke-failed', token: '${{ github.token }}' })
  })

  it('every checkout takes main, never the event commit, and persists no credentials', () => {
    const checkouts = Object.values(jobs)
      .flatMap((j: any) => j.steps ?? [])
      .filter((s: any) => /^actions\/checkout@/.test(s.uses ?? ''))
    expect(checkouts.length).toBe(6) // smoke, clear, blind, clear-blind, backend-down-streak, clear-backend-down
    for (const c of checkouts as any[]) {
      expect(c.uses).toBe('actions/checkout@v4')
      expect(c.with.ref).toBe('main')
      expect(c.with['persist-credentials']).toBe(false)
      expect(c.with['sparse-checkout-cone-mode']).toBe(false)
    }
    const smokeCheckout = jobs.smoke.steps[0]
    expect(String(smokeCheckout.with['sparse-checkout']).split('\n').filter(Boolean).sort()).toEqual(
      ['/.claude/pipeline.yml', '/scripts/lib/prod-smoke.mjs', '/scripts/pipeline/', '/scripts/prod-smoke-report.mjs'].sort(),
    )
    expect(jobs.smoke.steps[1]).toMatchObject({ uses: 'actions/setup-node@v4', with: { 'node-version': '24' } })
  })

  it("a last smoke step named for the streak count (issue 2202) runs after the report step whenever the sample confirmed Supabase down", () => {
    const steps = jobs.smoke.steps
    const step = steps.find((s: any) => s.name === CONFIRMED_DOWN_STEP_NAME)
    expect(step).toBeDefined()
    expect(steps[steps.length - 1]).toBe(step)
    expect(steps.indexOf(step)).toBeGreaterThan(steps.findIndex((s: any) => s.id === 'report'))
    expect(norm(step.if)).toBe("always() && steps.report.outputs.backend_down == 'true'")
    expect(step.env).toBeUndefined()
    expect(step.run).not.toContain('${{')
  })

  it('a smoke step named for the streak count (issue 2329) runs after the report step whenever production was rate limited, so a red 429 run is not mistaken for one that checked Supabase', () => {
    const steps = jobs.smoke.steps
    const step = steps.find((s: any) => s.name === RATE_LIMITED_STEP_NAME)
    expect(step).toBeDefined()
    expect(steps.indexOf(step)).toBeGreaterThan(steps.findIndex((s: any) => s.id === 'report'))
    expect(norm(step.if)).toBe("always() && steps.report.outputs.rate_limited == 'true'")
    expect(step.env).toBeUndefined()
    expect(step.run).not.toContain('${{')
  })

  it('the reconciler step receives every event value through env', () => {
    const step = jobs.smoke.steps.find((s: any) => s.id === 'report')
    expect(step.run).toBe('node scripts/prod-smoke-report.mjs')
    expect(step.env).toMatchObject({
      GH_TOKEN: '${{ github.token }}',
      // a dispatched run with a VALIDATED deployment id is reported as the deployment_status it stands for
      EVENT_NAME: "${{ steps.inputs.outputs.deployment_id != '' && 'deployment_status' || github.event_name }}",
      EVENT_DEPLOYMENT_ID: '${{ steps.inputs.outputs.deployment_id }}',
      DISPATCH_PR: '${{ inputs.pr }}',
    })
  })

  it('the deployment_id input is validated to digits in its own step before the reconciler, and never interpolated into a run: block', () => {
    const steps = jobs.smoke.steps
    const validate = steps.find((s: any) => s.id === 'inputs')
    expect(validate).toBeDefined()
    expect(steps.indexOf(validate)).toBeLessThan(steps.findIndex((s: any) => s.id === 'report'))
    expect(validate.env).toEqual({ INPUT_DEPLOYMENT_ID: '${{ inputs.deployment_id }}' })
    expect(validate.run).not.toContain('${{')
    expect(validate.run).toContain('*[!0-9]*') // anything with a non-digit is dropped, not passed on
    // the reconciler step reads only the validated output, never the raw input
    const report = steps.find((s: any) => s.id === 'report')
    expect(JSON.stringify(report)).not.toContain('inputs.deployment_id')
  })

  it('deployment_status job references no secrets and dispatches on main', () => {
    const j = jobs.dispatch
    // no secret, no environment, no checkout (so no repo code runs with the write-scoped token)
    expect(JSON.stringify(j)).not.toMatch(/secrets\./)
    expect(j.environment).toBeUndefined()
    expect((j.steps as any[]).some((s) => /^actions\/checkout@/.test(s.uses ?? ''))).toBe(false)
    expect(j.permissions).toEqual({ actions: 'write' })
    expect(j.env).toMatchObject({ GH_TOKEN: '${{ github.token }}', DEPLOYMENT_ID: '${{ github.event.deployment.id }}' })
    expect(j.steps).toHaveLength(1)
    const run: string = j.steps[0].run
    expect(run).toContain('gh workflow run prod-smoke.yml --ref main')
    expect(run).toContain('deployment_id=$DEPLOYMENT_ID')
    expect(run).not.toContain('${{')
    // the event runs this job and nothing else that could hold a secret
    for (const [id, job] of Object.entries(jobs) as [string, any][]) {
      if (id !== 'dispatch') expect(norm(job.if ?? ''), id).not.toMatch(/== 'deployment_status'/)
    }
  })

  // A job reading a secret on any other ref (pull request, fork, branch dispatch) would hand it to code the owner never
  // reviewed; the environment's main-only branch policy is what stops that, so every secret reader must declare it and none
  // may run on deployment_status (an event with no ref, which a main-only environment would reject).
  it('smoke/notify secrets come only from the prod-smoke environment', () => {
    const readers = Object.entries(jobs).filter(([, j]: [string, any]) => /secrets\./.test(JSON.stringify(j))).map(([id]) => id).sort()
    expect(readers).toEqual(['notify', 'smoke'])
    for (const id of readers) expect(jobs[id].environment, id).toBe('prod-smoke')
    // reusable-workflow callers cannot take an environment, so none may carry a secret (and none inherits them)
    for (const [id, j] of Object.entries(jobs) as [string, any][]) {
      if (j.uses) {
        expect(JSON.stringify(j), id).not.toMatch(/secrets\./)
        expect(j.secrets, id).toBeUndefined()
      }
    }
    // neither runs on deployment_status: smoke by its own `if`, notify because it needs a smoke that is then skipped
    expect(norm(jobs.smoke.if)).toBe("github.event_name != 'deployment_status'")
    expect(jobs.notify.needs).toContain('smoke')
    expect(norm(jobs.notify.if)).toContain("needs.smoke.result != 'skipped'")
    expect(norm(jobs.notify.if)).toMatch(/^always\(\) && needs\.smoke\.result != 'cancelled'/)
  })

  it('the direct Supabase probe (#2055) reads its URL and anon key through the report step env only, never a run: block or another step or job', () => {
    const report = jobs.smoke.steps.find((s: any) => s.id === 'report')
    expect(report.env.SUPABASE_PROBE_URL).toBe('${{ secrets.NEXT_PUBLIC_SUPABASE_URL }}')
    expect(report.env.SUPABASE_PROBE_ANON_KEY).toBe('${{ secrets.NEXT_PUBLIC_SUPABASE_ANON_KEY }}')
    const code = text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
    for (const name of ['SUPABASE_PROBE_URL', 'SUPABASE_PROBE_ANON_KEY', 'secrets.NEXT_PUBLIC_SUPABASE_URL', 'secrets.NEXT_PUBLIC_SUPABASE_ANON_KEY']) {
      expect(code.match(new RegExp(name.replace('.', '\\.') + '\\b', 'g')) ?? [], name).toHaveLength(1)
    }
    for (const [id, j] of Object.entries(jobs) as [string, any][]) {
      for (const s of j.steps ?? []) {
        if (typeof s.run === 'string') expect(s.run, `${id} run block`).not.toMatch(/SUPABASE_PROBE|NEXT_PUBLIC_SUPABASE/)
        if (s !== report) expect(JSON.stringify(s), `${id} step`).not.toMatch(/SUPABASE_PROBE|NEXT_PUBLIC_SUPABASE/)
      }
      expect(JSON.stringify({ ...j, steps: undefined }), `${id} job`).not.toMatch(/SUPABASE_PROBE|NEXT_PUBLIC_SUPABASE/)
    }
    // the service-role key never enters this workflow: the probe is anonymous
    expect(text).not.toMatch(/SERVICE_ROLE/)
  })

  it('the firewall bypass key reaches the smoke through the report step env only, never a run: block or another step', () => {
    const report = jobs.smoke.steps.find((s: any) => s.id === 'report')
    expect(report.env.PIPELINE_SMOKE_BYPASS_KEY).toBe('${{ secrets.SMOKE_BYPASS_KEY }}')
    // exactly one reference in the whole file outside comments, and it is that env line
    const code = text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
    expect(code.match(/PIPELINE_SMOKE_BYPASS_KEY/g) ?? []).toHaveLength(1)
    expect(code.match(/secrets\.SMOKE_BYPASS_KEY/g) ?? []).toHaveLength(1)
    for (const [id, j] of Object.entries(jobs) as [string, any][]) {
      for (const s of j.steps ?? []) {
        if (typeof s.run === 'string') expect(s.run, `${id} run block`).not.toMatch(/SMOKE_BYPASS_KEY/)
        if (s !== report) expect(JSON.stringify(s), `${id} step`).not.toMatch(/SMOKE_BYPASS_KEY/)
      }
      // flag-blind's issue text NAMES the secret as a fix instruction; that is documentation, not a reference to its value
      if (id !== 'smoke') expect(JSON.stringify({ ...j, steps: undefined, with: { ...j.with, detail: undefined } }), `${id} job`).not.toMatch(/SMOKE_BYPASS_KEY/)
    }
    expect(JSON.stringify({ ...jobs.smoke, steps: undefined })).not.toMatch(/SMOKE_BYPASS_KEY/)
    // the header explains it
    expect(text).toMatch(/x-smoke-key/)
    expect(text).toMatch(/Bypass/)
  })

  it('no `run:` block contains a ${{ expression }}', () => {
    const runs: string[] = []
    for (const j of Object.values(jobs) as any[]) for (const s of j.steps ?? []) if (typeof s.run === 'string') runs.push(s.run)
    expect(runs.length).toBeGreaterThanOrEqual(2) // the scan is not blind
    for (const r of runs) expect(r).not.toContain('${{')
    // and nothing in a step's `if:`/`run:` of the notify job reaches the secrets by expression
    expect(jobs.notify.steps.map((s: any) => s.if)).toEqual(["env.NTFY_TOPIC != ''"])
  })

  it('notify: secrets and run data reach the script through job env only', () => {
    expect(jobs.notify.env).toMatchObject({
      NTFY_TOPIC: '${{ secrets.NTFY_TOPIC }}',
      NTFY_SERVER: '${{ secrets.NTFY_SERVER }}',
      NTFY_TOKEN: '${{ secrets.NTFY_TOKEN }}',
    })
    expect(Object.keys(jobs.notify.env)).toEqual(expect.arrayContaining(['SUMMARY', 'RUN_URL']))
    // secrets appear nowhere else in the workflow (SMOKE_BYPASS_KEY and the two Supabase probe secrets have their own tests above)
    const secretRefs = text.match(/secrets\.[A-Z_]+/g) ?? []
    expect(new Set(secretRefs)).toEqual(new Set([
      'secrets.NTFY_TOPIC', 'secrets.NTFY_SERVER', 'secrets.NTFY_TOKEN', 'secrets.SMOKE_BYPASS_KEY',
      'secrets.NEXT_PUBLIC_SUPABASE_URL', 'secrets.NEXT_PUBLIC_SUPABASE_ANON_KEY',
    ]))
  })

  describe('blind alert (issue 1540)', () => {
    const BLIND_IF = "success() && github.event_name == 'schedule' && needs.smoke.result == 'success' && needs.smoke.outputs.inconclusive == 'true'"

    it('blind: runs only after a successful, inconclusive SCHEDULED smoke; reads actions and nothing else', () => {
      expect(jobs.blind.name).toBe('Production could not be checked')
      expect(jobs.blind.needs).toBe('smoke')
      expect(norm(jobs.blind.if)).toBe(BLIND_IF)
      expect(jobs.blind['runs-on']).toBe('ubuntu-latest')
      expect(Object.keys(jobs.blind.outputs).sort()).toEqual(['alert', 'since', 'streak', 'summary'])
      for (const k of ['alert', 'since', 'streak', 'summary']) expect(jobs.blind.outputs[k]).toBe(`${'$'}{{ steps.count.outputs.${k} }}`)
    })

    it('blind: its job name is the one the pure rule looks for, and the smoke job keeps the name the rule expects', async () => {
      const lib = await import('../lib/prod-smoke-blind.mjs')
      expect(jobs.blind.name).toBe(lib.BLIND_JOB_NAME)
      expect(jobs.smoke.name).toBe(lib.SMOKE_JOB_NAME)
      expect(doc.name === 'Production smoke').toBe(true)
      expect(lib.WORKFLOW_FILE).toBe('prod-smoke.yml')
    })

    it('blind: checks out main sparse (only its two scripts) and runs the shell with GH_TOKEN and the run id in env, no event value in run:', () => {
      const checkout = jobs.blind.steps.find((s: any) => /^actions\/checkout@/.test(s.uses ?? ''))
      expect(checkout.with.ref).toBe('main')
      expect(checkout.with['persist-credentials']).toBe(false)
      expect(String(checkout.with['sparse-checkout']).split('\n').filter(Boolean).sort()).toEqual(['/scripts/lib/prod-smoke-blind.mjs', '/scripts/prod-smoke-blind.mjs'])
      expect(jobs.blind.steps.find((s: any) => /^actions\/setup-node@/.test(s.uses ?? ''))).toMatchObject({ with: { 'node-version': '24' } })
      const step = jobs.blind.steps.find((s: any) => s.id === 'count')
      expect(step.run).toBe('node scripts/prod-smoke-blind.mjs')
      expect(step.env).toEqual({
        GH_TOKEN: '${{ github.token }}',
        GITHUB_REPOSITORY: '${{ github.repository }}',
        GITHUB_RUN_ID: '${{ github.run_id }}',
      })
    })

    it('flag-blind: needs smoke + blind, fires only on the alert, files prod-smoke-blind through broken-main-issue.yml', () => {
      const j = jobs['flag-blind']
      expect(j.needs).toEqual(['smoke', 'blind'])
      expect(norm(j.if)).toBe(norm(`always() && ${BLIND_ALERT}`))
      expect(j.uses).toBe('./.github/workflows/broken-main-issue.yml')
      expect(j.with.label).toBe('prod-smoke-blind')
      expect(j.with.summary).toContain('needs.blind.outputs.summary')
      expect(j.with.detail).toContain('needs.smoke.outputs.detail')
      expect(j.with.detail).toContain('needs.blind.outputs.since')
      expect(j.with.detail).toContain('github.run_id')
      expect(j.with.detail).toContain('SMOKE_BYPASS_KEY')
      expect(j.with.detail).toContain('Firewall')
      expect(j.with.detail).toContain('1540')
      const callee = parseYaml(readFileSync(join(process.cwd(), '.github/workflows/broken-main-issue.yml'), 'utf8')) as any
      for (const k of Object.keys(j.with)) expect(Object.keys(callee.on.workflow_call.inputs)).toContain(k)
    })

    it('notify: SUMMARY falls back blind summary -> smoke summary -> the old default', () => {
      const s = norm(jobs.notify.env.SUMMARY)
      expect(s).toContain('needs.blind.outputs.summary')
      expect(s.indexOf('needs.blind.outputs.summary')).toBeLessThan(s.indexOf('needs.smoke.outputs.summary'))
      expect(s).toContain("'Production smoke failed or could not complete'")
    })

    it('a backend-down run sends no push, a failed run does, and a blind alert still does even when the outcome is backend-down', () => {
      const down = { outcome: 'backend-down', clear: 'false', blind_open: 'false' }
      expect(which(SMOKE('success', down), SKIPPED)).toEqual({ blind: false, flag: false, clear: false, notify: false, flagBlind: false, clearBlind: false })
      expect(which(SMOKE('failure', { ...down, outcome: 'failed' }), SKIPPED)).toMatchObject({ flag: true, notify: true })
      // the blind branch is independent of the outcome
      expect(which(SMOKE('success', down), BLIND('success', 'true'))).toMatchObject({ flag: false, notify: true, flagBlind: true })
      // a blind job below its threshold alerts nothing
      expect(which(SMOKE('success', down), BLIND('success', 'false'))).toMatchObject({ notify: false })
    })

    it('a misconfigured probe (issue 2125) pushes on any run, with the run summary as the message, and flags and clears nothing by itself', () => {
      const bad = { probe_misconfigured: 'true' }
      // a green run: the push is the only effect
      expect(which(SMOKE('success', { clear: 'true', outcome: 'passed', ...bad }), SKIPPED)).toEqual({ blind: false, flag: false, clear: false, notify: true, flagBlind: false, clearBlind: false })
      // the same green run without the flag stays silent
      expect(which(SMOKE('success', { clear: 'true', outcome: 'passed', probe_misconfigured: 'false' }), SKIPPED)).toMatchObject({ notify: false })
      // an unhealthy run with a misconfigured probe is failed (fail closed), not backend-down: it flags and pushes
      expect(which(SMOKE('failure', { outcome: 'failed', ...bad }), SKIPPED)).toMatchObject({ flag: true, notify: true })
      // a cancelled or skipped smoke never pushes, whatever its stale outputs say
      for (const result of ['cancelled', 'skipped']) expect(which(SMOKE(result, { outcome: 'passed', ...bad }), SKIPPED)).toMatchObject({ notify: false })
    })

    it('a misconfigured probe is exposed as a smoke job output and its line reaches notify through the run summary', () => {
      expect(jobs.smoke.outputs.probe_misconfigured).toBe('${{ steps.report.outputs.probe_misconfigured }}')
      // SUMMARY is the blind summary, else the smoke summary (which carries the "Supabase probe misconfigured" line)
      expect(norm(jobs.notify.env.SUMMARY)).toContain('needs.smoke.outputs.summary')
      expect(text).toMatch(/canary/)
      expect(text).toMatch(/::warning::/)
    })

    it('clear-blind: closes the blind issue only when production was checked this run and one is open', () => {
      const j = jobs['clear-blind']
      expect(j.needs).toBe('smoke')
      expect(norm(j.if)).toBe(
        norm(`always() && needs.smoke.result != 'cancelled' && needs.smoke.result != 'skipped'
          && needs.smoke.outputs.inconclusive != 'true' && needs.smoke.outputs.outcome != ''
          && needs.smoke.outputs.blind_open == 'true'`),
      )
      const step = j.steps.find((s: any) => s.uses === './.github/actions/clear-broken-main')
      expect(step.with).toEqual({ label: 'prod-smoke-blind', token: '${{ github.token }}' })
      const checkout = j.steps.find((s: any) => /^actions\/checkout@/.test(s.uses ?? ''))
      expect(String(checkout.with['sparse-checkout']).split('\n').filter(Boolean)).toEqual(['/.github/actions/'])
    })

    // Evaluates the real `if:` strings over the output shapes the smoke job can produce. The grammar used by this workflow
    // is tiny (always(), success(), github.event_name, needs.<job>.result / outputs.<name>, ==, !=, &&, ||, parentheses,
    // single-quoted strings).
    const evalIf = (expr: string, needs: Record<string, { result: string; outputs?: Record<string, string> }>, event = 'schedule') => {
      const js = norm(expr)
        .replace(/always\(\)/g, 'true')
        .replace(/github\.event_name/g, JSON.stringify(event))
        .replace(/success\(\)/g, () => String(Object.values(needs).every((n) => n.result === 'success')))
        .replace(/needs\.([\w-]+)\.result/g, (_m, job) => JSON.stringify(needs[job]?.result ?? ''))
        .replace(/needs\.([\w-]+)\.outputs\.(\w+)/g, (_m, job, out) => JSON.stringify(needs[job]?.outputs?.[out] ?? ''))
        .replace(/==/g, '===').replace(/!=/g, '!==')
      expect(js).not.toMatch(/needs|github\.|\$\{\{/)
      return new Function(`return (${js})`)() as boolean
    }
    const SMOKE = (result: string, outputs: Record<string, string>) => ({ result, outputs: { clear: 'false', inconclusive: 'false', outcome: '', blind_open: 'false', alert_open: 'false', ...outputs } })
    const BLIND = (result: string, alert = 'false') => ({ result, outputs: { alert } })
    const which = (smokeNeed: ReturnType<typeof SMOKE>, blindNeed: ReturnType<typeof BLIND>, event = 'schedule') => ({
      blind: evalIf(jobs.blind.if, { smoke: smokeNeed }, event),
      flag: evalIf(jobs.flag.if, { smoke: smokeNeed }, event),
      clear: evalIf(jobs.clear.if, { smoke: smokeNeed }, event),
      notify: evalIf(jobs.notify.if, { smoke: smokeNeed, blind: blindNeed }, event),
      flagBlind: evalIf(jobs['flag-blind'].if, { smoke: smokeNeed, blind: blindNeed }, event),
      clearBlind: evalIf(jobs['clear-blind'].if, { smoke: smokeNeed }, event),
    })
    const SKIPPED = BLIND('skipped')

    it('a plain green run: no blind job, no flag, no push; clear-blind only while a blind issue is open', () => {
      const green = { clear: 'true', outcome: 'passed' }
      expect(which(SMOKE('success', green), SKIPPED)).toEqual({ blind: false, flag: false, clear: false, notify: false, flagBlind: false, clearBlind: false })
      expect(which(SMOKE('success', { ...green, blind_open: 'true' }), SKIPPED)).toMatchObject({ clearBlind: true, notify: false, flagBlind: false })
      expect(which(SMOKE('success', { ...green, alert_open: 'true' }), SKIPPED)).toMatchObject({ clear: true, clearBlind: false })
    })

    it('an inconclusive run: blind runs; push and issue only once the streak alerts; it never clears either issue', () => {
      const inc = { inconclusive: 'true', outcome: 'inconclusive', blind_open: 'false' }
      expect(which(SMOKE('success', inc), BLIND('success', 'false'))).toEqual({ blind: true, flag: false, clear: false, notify: false, flagBlind: false, clearBlind: false })
      expect(which(SMOKE('success', inc), BLIND('success', 'true'))).toEqual({ blind: true, flag: false, clear: false, notify: true, flagBlind: true, clearBlind: false })
      // a blind job that failed or was skipped alerts nothing
      expect(which(SMOKE('success', inc), BLIND('failure', 'true'))).toMatchObject({ notify: false, flagBlind: false })
      expect(which(SMOKE('success', inc), SKIPPED)).toMatchObject({ notify: false, flagBlind: false })
      // even if a blind issue is open, an inconclusive run proves nothing
      expect(which(SMOKE('success', { ...inc, blind_open: 'true' }), BLIND('success'))).toMatchObject({ clearBlind: false })
    })

    it('only a scheduled run counts toward the streak: deploy and manual runs never run blind, but a conclusive one still closes the blind issue (R3-B1)', () => {
      const inc = { inconclusive: 'true', outcome: 'inconclusive', blind_open: 'true' }
      for (const event of ['deployment_status', 'workflow_dispatch']) {
        // skipped blind job => no push, no issue, nothing cleared
        expect(which(SMOKE('success', inc), SKIPPED, event)).toEqual({ blind: false, flag: false, clear: false, notify: false, flagBlind: false, clearBlind: false })
        expect(which(SMOKE('success', { clear: 'true', outcome: 'passed', blind_open: 'true' }), SKIPPED, event)).toMatchObject({ blind: false, clearBlind: true })
      }
      expect(which(SMOKE('success', inc), BLIND('success'), 'schedule')).toMatchObject({ blind: true })
    })

    it('a red run (production reached): flags and pushes as before and closes the blind issue; a crash never closes it', () => {
      const red = which(SMOKE('failure', { outcome: 'failed', blind_open: 'true' }), SKIPPED)
      expect(red).toEqual({ blind: false, flag: true, clear: false, notify: true, flagBlind: false, clearBlind: true })
      const crash = which(SMOKE('failure', { outcome: 'crashed', blind_open: 'false' }), SKIPPED)
      expect(crash).toMatchObject({ flag: true, notify: true, clearBlind: false })
      // the step never wrote outputs at all (job-level failure): flag/notify as before, nothing cleared
      expect(which(SMOKE('failure', {}), SKIPPED)).toMatchObject({ flag: true, notify: true, clearBlind: false })
    })

    it('a cancelled or skipped smoke runs nothing', () => {
      for (const result of ['cancelled', 'skipped']) {
        expect(which(SMOKE(result, { outcome: 'passed', blind_open: 'true' }), SKIPPED)).toEqual({ blind: false, flag: false, clear: false, notify: false, flagBlind: false, clearBlind: false })
      }
    })

    it('the header documents the blind alert', () => {
      expect(text).toMatch(/BLIND/)
      expect(text).toMatch(/prod-smoke-blind/)
      expect(text).toMatch(/scripts\/lib\/prod-smoke-blind\.mjs/)
    })

    it('no event or job-output value reaches a run: block in the new jobs', () => {
      for (const id of ['blind', 'clear-blind']) {
        for (const s of jobs[id].steps) if (typeof s.run === 'string') expect(s.run).not.toContain('${{')
      }
    })
  })

  describe('backend-down streak alert (issues 2178 / 2180)', () => {
    const DOWN_IF = "success() && github.event_name == 'schedule' && needs.smoke.result == 'success' && needs.smoke.outputs.outcome == 'backend-down'"
    const SMOKE = (result: string, outputs: Record<string, string>) => ({ result, outputs: { clear: 'false', inconclusive: 'false', outcome: '', blind_open: 'false', backend_down_open: 'false', alert_open: 'false', ...outputs } })
    const STREAK = (result: string, alert = 'false') => ({ result, outputs: { alert } })
    const evalIf = (expr: string, needs: Record<string, { result: string; outputs?: Record<string, string> }>, event = 'schedule') => {
      const js = norm(expr)
        .replace(/always\(\)/g, 'true')
        .replace(/github\.event_name/g, JSON.stringify(event))
        .replace(/success\(\)/g, () => String(Object.values(needs).every((n) => n.result === 'success')))
        .replace(/needs\.([\w-]+)\.result/g, (_m, job) => JSON.stringify(needs[job]?.result ?? ''))
        .replace(/needs\.([\w-]+)\.outputs\.(\w+)/g, (_m, job, out) => JSON.stringify(needs[job]?.outputs?.[out] ?? ''))
        .replace(/==/g, '===').replace(/!=/g, '!==')
      expect(js).not.toMatch(/needs|github\.|\$\{\{/)
      return new Function(`return (${js})`)() as boolean
    }
    const which = (smokeNeed: ReturnType<typeof SMOKE>, streakNeed: ReturnType<typeof STREAK>, event = 'schedule') => ({
      streak: evalIf(jobs['backend-down-streak'].if, { smoke: smokeNeed }, event),
      flag: evalIf(jobs.flag.if, { smoke: smokeNeed }, event),
      notify: evalIf(jobs.notify.if, { smoke: smokeNeed, blind: STREAK('skipped'), 'backend-down-streak': streakNeed }, event),
      flagDown: evalIf(jobs['flag-backend-down'].if, { smoke: smokeNeed, 'backend-down-streak': streakNeed }, event),
      clearDown: evalIf(jobs['clear-backend-down'].if, { smoke: smokeNeed }, event),
    })
    const SKIPPED = STREAK('skipped')

    it('backend-down-streak: runs only after a successful SCHEDULED smoke whose outcome is backend-down; reads actions and nothing else', () => {
      const j = jobs['backend-down-streak']
      expect(j.name).toBe('Production reports Supabase down')
      expect(j.needs).toBe('smoke')
      expect(norm(j.if)).toBe(DOWN_IF)
      expect(j['runs-on']).toBe('ubuntu-latest')
      expect(j.permissions).toEqual({ actions: 'read', contents: 'read' })
      expect(Object.keys(j.outputs).sort()).toEqual(['alert', 'since', 'streak', 'summary'])
      for (const k of ['alert', 'since', 'streak', 'summary']) expect(j.outputs[k]).toBe(`${'$'}{{ steps.count.outputs.${k} }}`)
    })

    it('its job name is the marker the pure rule looks for, distinct from the blind marker', async () => {
      const lib = await import('../lib/prod-smoke-blind.mjs')
      expect(jobs['backend-down-streak'].name).toBe(lib.BACKEND_DOWN_JOB_NAME)
      expect(lib.STREAKS['backend-down'].markerJobName).toBe(lib.BACKEND_DOWN_JOB_NAME)
      expect(lib.BACKEND_DOWN_JOB_NAME).not.toBe(lib.BLIND_JOB_NAME)
    })

    it('checks out main sparse (its three scripts), runs the entry with GH_TOKEN and the run id in env, no event value in run:', () => {
      const j = jobs['backend-down-streak']
      const checkout = j.steps.find((s: any) => /^actions\/checkout@/.test(s.uses ?? ''))
      expect(checkout.with.ref).toBe('main')
      expect(checkout.with['persist-credentials']).toBe(false)
      expect(String(checkout.with['sparse-checkout']).split('\n').filter(Boolean).sort()).toEqual(
        ['/scripts/lib/prod-smoke-blind.mjs', '/scripts/prod-smoke-backend-down.mjs', '/scripts/prod-smoke-blind.mjs'],
      )
      const step = j.steps.find((s: any) => s.id === 'count')
      expect(step.run).toBe('node scripts/prod-smoke-backend-down.mjs')
      expect(step.env).toEqual({ GH_TOKEN: '${{ github.token }}', GITHUB_REPOSITORY: '${{ github.repository }}', GITHUB_RUN_ID: '${{ github.run_id }}' })
    })

    it('flag-backend-down: needs smoke + the streak, fires only on the alert, files prod-smoke-backend-down and says what to check', () => {
      const j = jobs['flag-backend-down']
      expect(j.needs).toEqual(['smoke', 'backend-down-streak'])
      expect(norm(j.if)).toBe(norm(`always() && ${BACKEND_DOWN_ALERT}`))
      expect(j.uses).toBe('./.github/workflows/broken-main-issue.yml')
      expect(j.with.label).toBe('prod-smoke-backend-down')
      expect(j.with.summary).toContain('needs.backend-down-streak.outputs.summary')
      expect(j.with.detail).toContain('needs.smoke.outputs.detail')
      expect(j.with.detail).toContain('needs.backend-down-streak.outputs.since')
      expect(j.with.detail).toContain('github.run_id')
      expect(j.with.detail).toContain('short Supabase outage never')
      for (const w of ['status page', 'paused or billing-restricted', 'Vercel Production env', '2178']) expect(j.with.detail, w).toContain(w)
      expect(j.with.detail).toContain("named in this issue's title") // the title carries the real secret name (backendDownSummary)
      const callee = parseYaml(readFileSync(join(process.cwd(), '.github/workflows/broken-main-issue.yml'), 'utf8')) as any
      for (const k of Object.keys(j.with)) expect(Object.keys(callee.on.workflow_call.inputs)).toContain(k)
    })

    it('clear-backend-down: closes the issue only when production was checked and was NOT backend-down, and one is open', () => {
      const j = jobs['clear-backend-down']
      expect(j.needs).toBe('smoke')
      expect(norm(j.if)).toBe(
        norm(`always() && needs.smoke.result != 'cancelled' && needs.smoke.result != 'skipped'
          && needs.smoke.outputs.inconclusive != 'true' && needs.smoke.outputs.outcome != ''
          && needs.smoke.outputs.outcome != 'backend-down' && needs.smoke.outputs.backend_down_open == 'true'`),
      )
      const step = j.steps.find((s: any) => s.uses === './.github/actions/clear-broken-main')
      expect(step.with).toEqual({ label: 'prod-smoke-backend-down', token: '${{ github.token }}' })
      const checkout = j.steps.find((s: any) => /^actions\/checkout@/.test(s.uses ?? ''))
      expect(String(checkout.with['sparse-checkout']).split('\n').filter(Boolean)).toEqual(['/.github/actions/'])
    })

    it('notify: SUMMARY falls back blind -> backend-down streak -> smoke summary -> the old default', () => {
      const s = norm(jobs.notify.env.SUMMARY)
      const at = (k: string) => s.indexOf(k)
      expect(at('needs.blind.outputs.summary')).toBeGreaterThanOrEqual(0)
      expect(at('needs.blind.outputs.summary')).toBeLessThan(at('needs.backend-down-streak.outputs.summary'))
      expect(at('needs.backend-down-streak.outputs.summary')).toBeLessThan(at('needs.smoke.outputs.summary'))
      expect(s).toContain("'Production smoke failed or could not complete'")
    })

    it('a single backend-down run stays silent; the streak marker runs and an alert pushes and files, on scheduled runs only', () => {
      const down = { outcome: 'backend-down', clear: 'false' }
      // the marker job runs (it only counts) but nothing is flagged, pushed or cleared
      expect(which(SMOKE('success', down), STREAK('success', 'false'))).toEqual({ streak: true, flag: false, notify: false, flagDown: false, clearDown: false })
      // the streak reached its threshold: one issue and one push, and still nothing closed
      expect(which(SMOKE('success', down), STREAK('success', 'true'))).toEqual({ streak: true, flag: false, notify: true, flagDown: true, clearDown: false })
      // a marker job that failed, was cancelled or skipped alerts nothing
      for (const r of ['failure', 'cancelled', 'skipped']) expect(which(SMOKE('success', down), STREAK(r, 'true'))).toMatchObject({ notify: false, flagDown: false })
      // deploy and manual runs never run the marker, so they never count toward the streak
      for (const event of ['deployment_status', 'workflow_dispatch']) expect(which(SMOKE('success', down), SKIPPED, event)).toMatchObject({ streak: false, notify: false, flagDown: false })
      // other outcomes never run it
      for (const outcome of ['passed', 'inconclusive', 'failed', 'crashed', '']) expect(which(SMOKE('success', { outcome }), SKIPPED).streak).toBe(false)
      expect(which(SMOKE('failure', { outcome: 'failed' }), SKIPPED).streak).toBe(false)
      // a cancelled or skipped smoke runs nothing
      for (const r of ['cancelled', 'skipped']) expect(which(SMOKE(r, down), SKIPPED)).toEqual({ streak: false, flag: false, notify: false, flagDown: false, clearDown: false })
    })

    it('clear: a checked run that is not backend-down closes the issue only while one is open; backend-down, inconclusive and crashed runs never do', () => {
      const open = { backend_down_open: 'true' }
      expect(which(SMOKE('success', { clear: 'true', outcome: 'passed', ...open }), SKIPPED).clearDown).toBe(true)
      expect(which(SMOKE('failure', { outcome: 'failed', ...open }), SKIPPED).clearDown).toBe(true) // red still reached production
      expect(which(SMOKE('success', { clear: 'true', outcome: 'passed' }), SKIPPED).clearDown).toBe(false) // nothing open: no runner
      expect(which(SMOKE('success', { outcome: 'backend-down', ...open }), SKIPPED).clearDown).toBe(false)
      expect(which(SMOKE('success', { inconclusive: 'true', outcome: 'inconclusive', ...open }), SKIPPED).clearDown).toBe(false)
      expect(which(SMOKE('failure', { outcome: 'crashed' }), SKIPPED).clearDown).toBe(false)
      expect(which(SMOKE('failure', { ...open }), SKIPPED).clearDown).toBe(false) // the step never wrote outputs
      for (const r of ['cancelled', 'skipped']) expect(which(SMOKE(r, { outcome: 'passed', ...open }), SKIPPED).clearDown).toBe(false)
    })

    it('the header documents the streak and no event or job-output value reaches a run: block in its jobs', () => {
      expect(text).toMatch(/BACKEND-DOWN STREAK/)
      expect(text).toMatch(/prod-smoke-backend-down/)
      expect(text).toMatch(/2178/)
      expect(text).not.toMatch(/Only the blind-streak alert pushes/)
      for (const id of ['backend-down-streak', 'clear-backend-down']) {
        for (const st of jobs[id].steps) if (typeof st.run === 'string') expect(st.run).not.toContain('${{')
      }
    })
  })

  it('notify script validates its config and never falls back or prints it', () => {
    const run: string = jobs.notify.steps[0].run
    expect(run).toContain('^[A-Za-z0-9_-]{1,64}$')
    expect(run).toContain('^[A-Za-z0-9_.-]{1,256}$')
    expect(run).toContain("u.protocol !== 'https:'")
    expect(run).toContain('AbortSignal.timeout(5000)')
    expect(run).toContain('priority: 4')
    expect(run).toContain('ntfy config invalid')
    // the default server is used only when NTFY_SERVER is empty
    expect(run).toContain("if (serverRaw !== '')")
    // never logs the topic / token / server values
    for (const secretName of ['topic', 'token', 'server', 'serverRaw']) {
      expect(run).not.toMatch(new RegExp(`console\\.log\\([^)]*\\b${secretName}\\b`))
    }
  })

  it('notify script runs: invalid config exits 0 without a network call', async () => {
    const { spawnSync } = await import('node:child_process')
    const script = (jobs.notify.steps[0].run as string)
      .replace(/^node - <<'NODE'\n/, '')
      .replace(/\nNODE\s*$/, '\n')
      .split('\n')
      .map((l) => l.replace(/^ {10}/, ''))
      .join('\n')
    const run = (env: Record<string, string>) =>
      spawnSync(process.execPath, ['-e', script], {
        env: { PATH: process.env.PATH ?? '', SUMMARY: 's', RUN_URL: 'https://example.invalid/run', ...env } as unknown as NodeJS.ProcessEnv,
        encoding: 'utf8',
      })
    const cases: Record<string, string>[] = [
      { NTFY_TOPIC: 'bad topic!' },
      { NTFY_TOPIC: 'ok', NTFY_SERVER: 'http://insecure.invalid' },
      { NTFY_TOPIC: 'ok', NTFY_SERVER: 'not a url' },
      { NTFY_TOPIC: 'ok', NTFY_TOKEN: 'bad token' },
    ]
    for (const bad of cases) {
      const r = run(bad)
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('ntfy config invalid')
      expect(r.stdout + r.stderr).not.toContain('insecure')
    }
  })
})
