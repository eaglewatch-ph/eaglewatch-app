import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { runCiRunner } from '../lib/ci-runner.mjs'
import { RUNNER_GROUPS } from '../lib/runner-groups.mjs'

type Res = { ok: boolean; code: number; out: string; err?: string }
const ok = (out = ''): Res => ({ ok: true, code: 0, out })
const fail = (err: string): Res => ({ ok: false, code: 1, out: '', err })

class FakeGh {
  vars = new Map<string, string>()
  remaining = 4000
  refuseFailedRerun = false
  refuseAllRerun = false
  // workflow file -> runs; each run has jobs with labels + status
  // alsoUnder: other workflow files that ALSO list this run (a reusable call can be listed twice)
  runs: { id: number; workflow: string; alsoUnder?: string[]; status: string; event?: string; headBranch?: string; refuseCancel?: boolean | 'completed'; jobs: { id: number; name?: string; status: string; labels: string[]; created_at?: string }[] }[] = []
  calls: string[][] = []
  gh = (args: string[]): Res => {
    this.calls.push(args)
    const a = args.join(' ')
    if (a.startsWith('variable list')) return ok(JSON.stringify([...this.vars].map(([name, value]) => ({ name, value }))))
    if (args[0] === 'variable' && args[1] === 'set') { this.vars.set(args[2], args[args.indexOf('--body') + 1]); return ok() }
    if (args[0] === 'variable' && args[1] === 'delete') return this.vars.delete(args[2]) ? ok() : fail(`variable ${args[2]} was not found`)
    if (a.startsWith('api rate_limit')) return ok(String(this.remaining))
    if (args[0] === 'run' && args[1] === 'list') {
      const wf = args[args.indexOf('--workflow') + 1]
      const st = args[args.indexOf('--status') + 1]
      return ok(JSON.stringify(this.runs.filter((r) => (r.workflow === wf || r.alsoUnder?.includes(wf)) && r.status === st).map((r) => ({ databaseId: r.id, event: r.event ?? 'pull_request', headBranch: r.headBranch ?? 'feature/x' }))))
    }
    const jobsM = /actions\/runs\/(\d+)\/jobs/.exec(a)
    if (jobsM) return ok(JSON.stringify({ jobs: this.runs.find((r) => r.id === +jobsM[1])!.jobs }))
    if (args[0] === 'run' && args[1] === 'cancel') { const r = this.runs.find((x) => x.id === +args[2])!; if (r.refuseCancel === 'completed') { r.status = 'completed'; return fail('HTTP 409: Cannot cancel a workflow run that is completed') } if (r.refuseCancel) return fail('HTTP 403: Resource not accessible'); r.status = 'completed'; return ok() }
    if (args[0] === 'run' && args[1] === 'view') return ok(JSON.stringify({ status: this.runs.find((r) => r.id === +args[2])!.status }))
    if (args[0] === 'run' && args[1] === 'rerun') return this.refuseAllRerun ? fail('run cannot be rerun') : args.includes('--failed') && this.refuseFailedRerun ? fail('no failed jobs to re-run') : ok()
    return fail(`unexpected gh ${a}`)
  }
  async run(...argv: string[]) {
    const lines: string[] = []
    const io = { log: (...x: unknown[]) => lines.push(x.join(' ')), error: (...x: unknown[]) => lines.push(x.join(' ')) }
    const { code } = await runCiRunner({ argv, gh: this.gh, sleep: async () => {}, io })
    return { code, text: lines.join('\n') }
  }
  mutating() { return this.calls.filter((c) => (c[0] === 'variable' && c[1] !== 'list') || (c[0] === 'run' && ['cancel', 'rerun'].includes(c[1]))) }
}

const UC = 'ubicloud-standard-4-ubuntu-2404'

describe('ci:runner status', () => {
  it('prints every group, set or hosted', async () => {
    const g = new FakeGh(); g.vars.set('CI_RUNNER_CHECKS', UC)
    const { code, text } = await g.run('status')
    expect(code).toBe(0)
    expect(text).toMatch(/CHECKS\s+ubicloud-standard-4-ubuntu-2404/)
    expect(text).toMatch(/LIGHT\s+hosted \(ubuntu-latest\)/)
    expect(text).toMatch(/BROWSER\s+hosted \(ubuntu-24\.04\)/)
  })
})

describe('ci:runner set', () => {
  it('sets a valid label', async () => {
    const g = new FakeGh()
    expect((await g.run('set', 'checks', UC)).code).toBe(0)
    expect(g.vars.get('CI_RUNNER_CHECKS')).toBe(UC)
  })
  it.each(['ubicloud-standard-4', 'ubicloud-standard-3-ubuntu-2404', 'ubuntu-latest', '', '  ', 'UBICLOUD-STANDARD-2-UBUNTU-2404'])(
    'refuses %j (Review Focus 2) and changes nothing', async (label) => {
      const g = new FakeGh()
      const { code, text } = await g.run('set', 'checks', label)
      expect(code).toBe(2)
      expect(text).toMatch(/label/)
      expect(g.mutating()).toEqual([])
    })
  it('refuses an unknown group', async () => {
    const g = new FakeGh()
    expect((await g.run('set', 'fast', UC)).code).toBe(2)
    expect(g.mutating()).toEqual([])
  })
  it('set all applies one label to every group', async () => {
    const g = new FakeGh()
    await g.run('set', 'all', UC)
    expect([...g.vars.keys()].sort()).toEqual(['CI_RUNNER_BROWSER', 'CI_RUNNER_CHECKS', 'CI_RUNNER_DB', 'CI_RUNNER_LIGHT'])
  })
})

describe('ci:runner hosted', () => {
  it('deletes the variable', async () => {
    const g = new FakeGh(); g.vars.set('CI_RUNNER_DB', UC)
    expect((await g.run('hosted', 'db')).code).toBe(0)
    expect(g.vars.has('CI_RUNNER_DB')).toBe(false)
  })
  it('hosted all tolerates groups that were never set (Review Focus 3)', async () => {
    const g = new FakeGh(); g.vars.set('CI_RUNNER_CHECKS', UC)
    const { code, text } = await g.run('hosted', 'all')
    expect(code).toBe(0)
    expect(g.vars.size).toBe(0)
    expect(text).toMatch(/LIGHT.*already hosted/)
  })
  it('reminds that without an open ci-allowance:hold issue ci:allowance moves the group back to Ubicloud (not on a dry run)', async () => {
    const g = new FakeGh(); g.vars.set('CI_RUNNER_DB', UC)
    const reminder = /without an open ci-allowance:hold issue, ci:allowance moves the group\(s\) back to Ubicloud at its next check/
    expect((await g.run('hosted', 'db')).text).toMatch(reminder)
    expect((await g.run('hosted', 'db', '--dry-run')).text).not.toMatch(reminder)
  })
})

describe('ci:runner hosted --requeue', () => {
  const stuck = (id: number, workflow: string, status: string, labels: string[], jobStatus = 'queued') =>
    ({ id, workflow, status, jobs: [{ id: id * 10, status: 'completed', labels: ['ubuntu-latest'] }, { id: id * 10 + 1, status: jobStatus, labels }] })

  it('cancels and re-runs ONLY runs with a job queued on ubicloud-* — including in_progress runs (Review Focus 4)', async () => {
    const g = new FakeGh(); g.vars.set('CI_RUNNER_CHECKS', UC)
    g.runs = [
      stuck(1, 'checks.yml', 'in_progress', [UC]),            // decide done, checks waiting on Ubicloud
      stuck(2, 'checks.yml', 'queued', ['ubuntu-latest']),    // waiting on GitHub-hosted: leave alone
      stuck(3, 'checks.yml', 'in_progress', [UC], 'in_progress'), // already running on Ubicloud: leave alone
    ]
    const { code } = await g.run('hosted', 'checks', '--requeue')
    expect(code).toBe(0)
    const cancels = g.calls.filter((c) => c[0] === 'run' && c[1] === 'cancel').map((c) => c[2])
    const reruns = g.calls.filter((c) => c[0] === 'run' && c[1] === 'rerun')
    expect(cancels).toEqual(['1'])
    expect(reruns).toEqual([['run', 'rerun', '1', '--failed']])
  })
  it('falls back to a full re-run when rerun --failed is refused', async () => {
    const g = new FakeGh(); g.refuseFailedRerun = true
    g.runs = [stuck(1, 'checks.yml', 'queued', [UC])]
    const { code, text } = await g.run('hosted', 'checks', '--requeue')
    expect(code).toBe(0)
    expect(g.calls.filter((c) => c[0] === 'run' && c[1] === 'rerun')).toEqual([['run', 'rerun', '1', '--failed'], ['run', 'rerun', '1']])
    expect(text).toMatch(/re-running the whole run/)
  })
  it('exits non-zero and does not count a run whose re-run failed (Codex review 2026-10-09)', async () => {
    const g = new FakeGh(); g.refuseAllRerun = true
    g.runs = [stuck(1, 'checks.yml', 'queued', [UC]), stuck(2, 'checks.yml', 'in_progress', [UC])]
    const { code, text } = await g.run('hosted', 'checks', '--requeue')
    expect(code).toBe(1)
    expect(text).toMatch(/re-run FAILED/)
    expect(text).not.toMatch(/^2 stuck run\(s\) moved to hosted/m)
    expect(text).toMatch(/0 of 2/)
  })
  it('only lists workflows of the named group', async () => {
    const g = new FakeGh()
    await g.run('hosted', 'db', '--requeue')
    const listed = g.calls.filter((c) => c[0] === 'run' && c[1] === 'list').map((c) => c[c.indexOf('--workflow') + 1])
    expect([...new Set(listed)]).toEqual(RUNNER_GROUPS.DB.workflows)
    expect(listed).not.toContain('checks.yml')
  })
  const named = (r: ReturnType<typeof stuck>, name: string, event?: string) => ({ ...r, event, jobs: r.jobs.map((j, i) => (i === 1 ? { ...j, name } : j)) })
  it.each([
    ['DB', 'db', 'ubicloud-standard-2-ubuntu-2404', 'replay / Replay from zero', 'Acceptance / replay / Replay from zero'],
    ['BROWSER', 'browser', 'ubicloud-standard-4-ubuntu-2404', 'e2e / Playwright suite', 'Acceptance / e2e / Playwright suite'],
  ])('cancels and re-runs a queue-gate run reported under queue-gate.yml (%s job queued on Ubicloud) — #1846', async (_g, arg, label, n1, n2) => {
    const g = new FakeGh()
    g.runs = [
      named(stuck(7, 'queue-gate.yml', 'in_progress', [label]), n1),
      named(stuck(8, 'queue-gate-acceptance.yml', 'queued', [label]), n2),
      stuck(9, 'queue-gate.yml', 'in_progress', ['ubuntu-latest']),
    ]
    const { code } = await g.run('hosted', arg, '--requeue')
    expect(code).toBe(0)
    expect(g.calls.filter((c) => c[0] === 'run' && c[1] === 'cancel').map((c) => c[2]).sort()).toEqual(['7', '8'])
    expect(g.calls.filter((c) => c[0] === 'run' && c[1] === 'rerun')).toEqual([['run', 'rerun', '7', '--failed'], ['run', 'rerun', '8', '--failed']])
  })
  // R1-B1: queue-gate.yml is in both DB and BROWSER; a selected group must only act on ITS queued jobs.
  it.each([
    ['db', 'e2e / Playwright suite', false],
    ['browser', 'replay / Replay from zero', false],
    ['browser', 'e2e / Playwright suite', true],
    ['db', 'embed / Embed probe', true],
    ['db', 'Acceptance / replay / SQL arms (shard 1/3)', true],
  ])('hosted %s --requeue: queue run whose only queued Ubicloud job is %j is %s', async (arg, jobName, cancelled) => {
    const g = new FakeGh()
    g.runs = [named(stuck(7, 'queue-gate.yml', 'in_progress', ['ubicloud-standard-4-ubuntu-2404']), jobName)]
    const { code, text } = await g.run('hosted', arg, '--requeue')
    expect(code).toBe(0)
    expect(g.calls.filter((c) => c[0] === 'run' && c[1] === 'cancel').map((c) => c[2])).toEqual(cancelled ? ['7'] : [])
    expect(g.calls.filter((c) => c[0] === 'run' && c[1] === 'rerun')).toHaveLength(cancelled ? 1 : 0)
    expect(text).toMatch(cancelled ? /^1 stuck run\(s\) moved to hosted/m : /^0 stuck run\(s\) moved to hosted/m)
  })
  it('an unattributable queued Ubicloud job: left alone (and said so) for one group, counted for hosted all', async () => {
    const g = new FakeGh()
    g.runs = [named(stuck(7, 'queue-gate.yml', 'in_progress', [UC]), 'mystery / Something new')]
    const one = await g.run('hosted', 'db', '--requeue')
    expect(g.calls.filter((c) => c[0] === 'run' && c[1] === 'cancel')).toEqual([])
    expect(one.text).toMatch(/run 7 \(queue-gate\.yml\): queued Ubicloud job\(s\) not attributable to DB \(mystery \/ Something new\) — left alone/)
    const all = await g.run('hosted', 'all', '--requeue')
    expect(g.calls.filter((c) => c[0] === 'run' && c[1] === 'cancel').map((c) => c[2])).toEqual(['7'])
    expect(all.text).toMatch(/^1 stuck run\(s\) moved to hosted/m)
  })
  it('a run with queued jobs of two groups is recovered when either is selected', async () => {
    const g = new FakeGh()
    const r = named(stuck(7, 'queue-gate.yml', 'in_progress', [UC]), 'e2e / Playwright suite')
    r.jobs.push({ id: 99, name: 'replay / Replay from zero', status: 'queued', labels: [UC] })
    g.runs = [r]
    await g.run('hosted', 'db', '--requeue')
    expect(g.calls.filter((c) => c[0] === 'run' && c[1] === 'cancel').map((c) => c[2])).toEqual(['7'])
  })
  // R1-F3: cancelling a merge_group run fails the gate and drops the PR from the queue: cancel only.
  it('a merge_group run is cancelled but NOT re-run, reported separately and not counted as moved', async () => {
    const g = new FakeGh()
    g.runs = [
      named(stuck(7, 'queue-gate.yml', 'in_progress', [UC]), 'replay / Replay from zero', 'merge_group'),
      named(stuck(8, 'queue-gate.yml', 'queued', [UC]), 'replay / Replay from zero', 'pull_request'),
    ]
    const res = await runCiRunner({ argv: ['hosted', 'db', '--requeue'], gh: g.gh, sleep: async () => {}, io: { log: () => {}, error: () => {} } })
    expect(res).toEqual({ code: 0, mergeQueueCancelled: [7], mergeQueueLabels: ['run 7'] })
    expect(g.calls.filter((c) => c[0] === 'run' && c[1] === 'cancel').map((c) => c[2]).sort()).toEqual(['7', '8'])
    expect(g.calls.filter((c) => c[0] === 'run' && c[1] === 'rerun')).toEqual([['run', 'rerun', '8', '--failed']])
    g.runs.forEach((r) => { r.status = 'in_progress' }); g.calls = []
    const { text } = await g.run('hosted', 'db', '--requeue')
    expect(text).toMatch(/^1 stuck run\(s\) moved to hosted\./m)
    expect(text).toMatch(/1 merge-queue run\(s\) cancelled \(run 7\) — put their PRs back in the merge queue/)
  })
  it('R2-F1: a merge_group run is reported as its PR when the queue branch parses, as the run id otherwise', async () => {
    const g = new FakeGh()
    g.runs = [
      { ...named(stuck(7, 'queue-gate.yml', 'in_progress', [UC]), 'replay / Replay from zero', 'merge_group'), headBranch: 'gh-readonly-queue/main/pr-1234-0a1b2c3d4e5f' },
      { ...named(stuck(9, 'queue-gate.yml', 'in_progress', [UC]), 'replay / Replay from zero', 'merge_group'), headBranch: 'something-else' },
    ]
    const res = await runCiRunner({ argv: ['hosted', 'db', '--requeue'], gh: g.gh, sleep: async () => {}, io: { log: () => {}, error: () => {} } })
    expect([...(res.mergeQueueLabels ?? [])].sort()).toEqual(['PR #1234 (run 7)', 'run 9'])
    g.runs.forEach((r) => { r.status = 'in_progress' })
    const { text } = await g.run('hosted', 'db', '--requeue')
    expect(text).toMatch(/2 merge-queue run\(s\) cancelled \(.*PR #1234 \(run 7\).*\) — put their PRs back/)
    g.runs.forEach((r) => { r.status = 'in_progress' })
    const dry = await g.run('hosted', 'db', '--requeue', '--dry-run')
    expect(dry.text).toMatch(/would cancel PR #1234 \(run 7\) \(merge queue/)
    expect(g.calls.some((c) => c[0] === 'run' && c[1] === 'list' && c.join(' ').includes('databaseId,event,headBranch'))).toBe(true)
  })
  it('R2-B1: a merge_group run whose cancel gh refuses is a failure (exit 1), not reported as cancelled', async () => {
    const g = new FakeGh()
    g.runs = [
      { ...named(stuck(7, 'queue-gate.yml', 'in_progress', [UC]), 'replay / Replay from zero', 'merge_group'), headBranch: 'gh-readonly-queue/main/pr-55-abcdef0', refuseCancel: true },
      named(stuck(8, 'queue-gate.yml', 'in_progress', [UC]), 'replay / Replay from zero', 'merge_group'),
    ]
    const res = await runCiRunner({ argv: ['hosted', 'db', '--requeue'], gh: g.gh, sleep: async () => {}, io: { log: () => {}, error: () => {} } })
    expect(res).toEqual({ code: 1, mergeQueueCancelled: [8], mergeQueueLabels: ['run 8'] })
    g.runs.forEach((r) => { r.status = 'in_progress' })
    const { text } = await g.run('hosted', 'db', '--requeue')
    expect(text).toMatch(/PR #55 \(run 7\): merge-queue run NOT cancelled — HTTP 403: Resource not accessible/)
    expect(text).toMatch(/0 of 1 .*recovery FAILED.*: 7/)
    expect(text).not.toMatch(/cancelled \(.*PR #55/)
  })
  it('R3-F2: a merge_group run whose cancel is refused because it already completed is neither failed nor cancelled', async () => {
    const g = new FakeGh()
    g.runs = [
      { ...named(stuck(7, 'queue-gate.yml', 'in_progress', [UC]), 'replay / Replay from zero', 'merge_group'), headBranch: 'gh-readonly-queue/main/pr-55-abcdef0', refuseCancel: 'completed' },
      named(stuck(8, 'queue-gate.yml', 'in_progress', [UC]), 'replay / Replay from zero', 'merge_group'),
    ]
    const lines: string[] = []
    const io = { log: (...x: unknown[]) => lines.push(x.join(' ')), error: (...x: unknown[]) => lines.push(x.join(' ')) }
    const res = await runCiRunner({ argv: ['hosted', 'db', '--requeue'], gh: g.gh, sleep: async () => {}, io })
    expect(res).toEqual({ code: 0, mergeQueueCancelled: [8], mergeQueueLabels: ['run 8'] })
    const text = lines.join('\n')
    expect(text).toMatch(/PR #55 \(run 7\): merge-queue run finished on its own/)
    expect(text).not.toMatch(/NOT cancelled|recovery FAILED/)
    expect(text).not.toMatch(/cancelled \(.*PR #55/)
    // R4-S1: a run that finished on its own was not recovered, so it is not counted as moved
    expect(text).not.toMatch(/moved to hosted/)
  })
  it('R4-S1: a self-finished merge_group run is left out of the moved and failure counts', async () => {
    const g = new FakeGh()
    g.runs = [
      { ...named(stuck(7, 'queue-gate.yml', 'in_progress', [UC]), 'replay / Replay from zero', 'merge_group'), refuseCancel: 'completed' },
      stuck(9, 'migration-replay.yml', 'queued', [UC]),
    ]
    const { code, text } = await g.run('hosted', 'db', '--requeue')
    expect(code).toBe(0)
    expect(text).toMatch(/^1 stuck run\(s\) moved to hosted\.$/m)
    expect(text).not.toMatch(/2 stuck run\(s\) moved/)
  })
  it('R3-F2: a merge_group run that refuses cancel and is still queued stays a failure', async () => {
    const g = new FakeGh()
    g.runs = [{ ...named(stuck(7, 'queue-gate.yml', 'queued', [UC]), 'replay / Replay from zero', 'merge_group'), refuseCancel: true }]
    const { code, text } = await g.run('hosted', 'db', '--requeue')
    expect(code).toBe(1)
    expect(text).toMatch(/run 7: merge-queue run NOT cancelled/)
    expect(text).not.toMatch(/finished on its own/)
  })
  it('--dry-run says a merge_group run would be cancelled without a re-run', async () => {
    const g = new FakeGh()
    g.runs = [named(stuck(7, 'queue-gate.yml', 'in_progress', [UC]), 'replay / Replay from zero', 'merge_group')]
    const { text } = await g.run('hosted', 'db', '--requeue', '--dry-run')
    expect(text).toMatch(/would cancel run 7 \(merge queue: no re-run/)
    expect(g.mutating()).toEqual([])
  })
  it('only merge_group runs stuck: no "0 moved" line, exit 0', async () => {
    const g = new FakeGh()
    g.runs = [named(stuck(7, 'queue-gate.yml', 'in_progress', [UC]), 'replay / Replay from zero', 'merge_group')]
    const { code, text } = await g.run('hosted', 'db', '--requeue')
    expect(code).toBe(0)
    expect(text).not.toMatch(/moved to hosted/)
    expect(text).toMatch(/merge-queue run\(s\) cancelled/)
  })
  it('handles a run id listed under two workflows once (one jobs lookup, one cancel, one re-run)', async () => {
    const g = new FakeGh()
    g.runs = [{ ...named(stuck(7, 'queue-gate.yml', 'queued', ['ubicloud-standard-2-ubuntu-2404']), 'replay / SQL arms (shard 2/3)'), alsoUnder: ['queue-gate-acceptance.yml', 'migration-replay.yml'] }]
    const { code, text } = await g.run('hosted', 'db', '--requeue')
    expect(code).toBe(0)
    expect(g.calls.filter((c) => /actions\/runs\/7\/jobs/.test(c.join(' ')))).toHaveLength(1)
    expect(g.calls.filter((c) => c[0] === 'run' && c[1] === 'cancel')).toEqual([['run', 'cancel', '7']])
    expect(g.calls.filter((c) => c[0] === 'run' && c[1] === 'rerun')).toEqual([['run', 'rerun', '7', '--failed']])
    expect(text).toMatch(/^1 stuck run\(s\) moved to hosted/m)
  })
  it('--dry-run reports but mutates nothing', async () => {
    const g = new FakeGh(); g.vars.set('CI_RUNNER_CHECKS', UC)
    g.runs = [stuck(1, 'checks.yml', 'queued', [UC])]
    const { code, text } = await g.run('hosted', 'checks', '--requeue', '--dry-run')
    expect(code).toBe(0)
    expect(text).toMatch(/would cancel \+ re-run run 1/)
    expect(g.mutating()).toEqual([])
  })
  it('refuses to scan when the shared API budget is low', async () => {
    const g = new FakeGh(); g.remaining = 300
    const { code, text } = await g.run('hosted', 'all', '--requeue')
    expect(code).toBe(1)
    expect(text).toMatch(/rate limit/)
    expect(g.calls.some((c) => c[0] === 'run')).toBe(false)
  })
  it('stops at 20 stuck runs and lists the rest instead of looping', async () => {
    const g = new FakeGh()
    g.runs = Array.from({ length: 25 }, (_, i) => stuck(i + 1, 'checks.yml', 'queued', [UC]))
    const { code, text } = await g.run('hosted', 'checks', '--requeue')
    expect(code).toBe(1)
    expect(g.calls.filter((c) => c[0] === 'run' && c[1] === 'cancel')).toHaveLength(20)
    expect(text).toMatch(/5 more/)
  })
})

// #1846: a routed job that runs as a reusable call is listed under its CALLER's workflow name, so the
// requeue scan must name every caller. Parse the real workflows so a caller added later fails here.
describe('RUNNER_GROUPS[g].workflows covers every caller of a routed workflow (#1846)', () => {
  const dir = join(__dirname, '..', '..', '.github', 'workflows')
  const files = readdirSync(dir).filter((f) => f.endsWith('.yml'))
  const text = new Map(files.map((f) => [f, readFileSync(join(dir, f), 'utf8')]))
  const callersOf = (callee: string) =>
    files.filter((f) => text.get(f)!.split('\n').some((l) => /^\s*uses:\s*\.\/\.github\/workflows\/(\S+?)\s*(#.*)?$/.exec(l)?.[1] === callee))
  /** Every workflow that can carry the callee's jobs under its own name: callers, transitively. */
  const allCallers = (callee: string, seen = new Set<string>()): Set<string> => {
    for (const c of callersOf(callee)) if (!seen.has(c)) { seen.add(c); allCallers(c, seen) }
    return seen
  }
  // a file whose only trigger is workflow_call never shows up under its own name
  const triggers = (f: string) => {
    const m = /^on:[^\n]*\n((?:[ \t]+[^\n]*\n|\n)*)/m.exec(text.get(f)!)
    return [...(m?.[1] ?? '').matchAll(/^ {2}(\w+):/gm)].map((x) => x[1])
  }
  const callOnly = (f: string) => triggers(f).join() === 'workflow_call'

  it('finds the known caller chain (guards the parser itself)', () => {
    expect([...allCallers('e2e.yml')].sort()).toEqual(['queue-gate-acceptance.yml', 'queue-gate.yml'])
    expect([...allCallers('migration-replay.yml')]).toEqual(expect.arrayContaining(['queue-gate.yml', 'queue-gate-acceptance.yml']))
    expect([...allCallers('tap-target-measure.yml')].sort()).toEqual(['tap-target-smoke-auto.yml', 'tap-target-smoke.yml'])
    expect(callOnly('tap-target-measure.yml')).toBe(true)
    expect(callOnly('e2e.yml')).toBe(false)
  })
  // every job whose runs-on reads vars.CI_RUNNER_<GROUP> must be listed in that group (R1-F1)
  const routedIn = (f: string) => {
    const out: { job: string; group: string; name: string }[] = []
    let cur: { job: string; name: string } | null = null
    let inJobs = false
    for (const line of text.get(f)!.split('\n')) {
      if (/^jobs:/.test(line)) { inJobs = true; continue }
      if (!inJobs) continue
      const j = /^ {2}([\w-]+):\s*$/.exec(line)
      if (j) { cur = { job: j[1], name: j[1] }; continue }
      const n = /^ {4}name:\s*(.+?)\s*$/.exec(line)
      if (n && cur) cur.name = n[1].replace(/^['"]|['"]$/g, '')
      const r = /^ {4}runs-on:.*vars\.CI_RUNNER_(\w+)/.exec(line)
      if (r && cur) out.push({ ...cur, group: r[1] })
    }
    return out
  }
  it('finds routed jobs in the workflow files (guards the parser itself)', () => {
    expect(routedIn('migration-replay.yml').map((r) => r.job)).toEqual(['replay', 'sql-arms-shard'])
    expect(routedIn('embed-probe.yml')).toEqual([{ job: 'probe', name: 'Embed probe', group: 'DB' }])
  })
  it('every routed job is listed in its group, and shared-workflow groups match its real name', () => {
    const missing: string[] = []
    const unmatched: string[] = []
    for (const f of files) for (const r of routedIn(f)) {
      const def = (RUNNER_GROUPS as Record<string, { jobs: { file: string; job: string }[]; jobNames?: RegExp[] }>)[r.group]
      if (!def) { missing.push(`${f}#${r.job}: unknown group ${r.group}`); continue }
      if (!def.jobs.some((j) => j.file === f && j.job === r.job)) missing.push(`${f}#${r.job} (${r.group})`)
      const plain = r.name.replace(/\$\{\{[^}]*\}\}/g, '1')
      if (def.jobNames && !def.jobNames.some((re) => re.test(plain))) unmatched.push(`${f}#${r.job} name ${JSON.stringify(plain)}`)
    }
    expect(missing).toEqual([])
    expect(unmatched).toEqual([])
  })
  for (const [group, def] of Object.entries(RUNNER_GROUPS)) {
    it(`${group}: scans each routed job's file (unless call-only) and all its callers`, () => {
      const need = new Set<string>()
      for (const { file } of def.jobs) {
        if (!callOnly(file)) need.add(file)
        for (const c of allCallers(file)) need.add(c)
      }
      expect([...need].filter((f) => !def.workflows.includes(f)).sort()).toEqual([])
    })
  }
})
