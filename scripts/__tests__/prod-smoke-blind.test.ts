import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BACKEND_DOWN_JOB_NAME, BLIND_JOB_NAME, CONFIRMED_DOWN_STEP_NAME, RATE_LIMITED_STEP_NAME, BLIND_THRESHOLD, RUN_LIST_SIZE, SMOKE_JOB_NAME, STREAKS, WORKFLOW_FILE, backendDownSummary, blindSummary, classifyRun, computeBlindStreak, formatBlindOutputs,
} from '../lib/prod-smoke-blind.mjs'
import { createGh, main } from '../prod-smoke-blind.mjs'
import { main as mainBackendDown } from '../prod-smoke-backend-down.mjs'

type Job = { name: string; conclusion: string | null; steps?: { name: string; conclusion: string | null }[] }
const smoke = (conclusion: string): Job => ({ name: SMOKE_JOB_NAME, conclusion })
const blind = (conclusion: string): Job => ({ name: BLIND_JOB_NAME, conclusion })
// the job lists of the run shapes the workflow can produce
const BLIND_RUN = [smoke('success'), blind('success')]
const GREEN_RUN = [smoke('success'), { name: 'Clear the production smoke issue', conclusion: 'skipped' }, blind('skipped')]
const RED_RUN = [smoke('failure'), blind('skipped')]
const PREVIEW_RUN = [smoke('skipped'), blind('skipped')]

const NOW = Date.parse('2026-10-28T12:00:00Z')
const at = (hoursAgo: number) => new Date(NOW - hoursAgo * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
const mkRuns = (shapes: Job[][]) => shapes.map((jobs, i) => ({ id: 100 + i, created_at: at((i + 1) * 6), jobs }))
const streakOf = (shapes: Job[][], over: Record<string, unknown> = {}) => {
  const runs = mkRuns(shapes)
  const byId = new Map(runs.map((r) => [r.id, r.jobs]))
  const getJobs = vi.fn(async (run: { id: number }) => byId.get(run.id) ?? [])
  return computeBlindStreak({ runs, getJobs, currentRunId: 999, now: () => NOW, ...over }).then((r) => ({ ...r, getJobs }))
}

describe('constants', () => {
  it('threshold is 2 (about two days of the daily schedule) and one page of 30 runs is read', () => {
    expect(BLIND_THRESHOLD).toBe(2)
    expect(RUN_LIST_SIZE).toBe(30)
    expect(WORKFLOW_FILE).toBe('prod-smoke.yml')
  })
})

describe('classifyRun', () => {
  it('a run whose blind job succeeded is a blind run', () => {
    expect(classifyRun(BLIND_RUN)).toBe('blind')
  })
  it('a blind job that failed or was cancelled still marks the run blind: it only runs after an inconclusive smoke (R1-F1)', () => {
    expect(classifyRun([smoke('success'), blind('failure')])).toBe('blind')
    expect(classifyRun([smoke('success'), blind('cancelled')])).toBe('blind')
  })
  it('a run whose smoke job was skipped or never existed is ignored (a run cancelled while pending, a skipped smoke)', () => {
    expect(classifyRun(PREVIEW_RUN)).toBe('ignore')
    expect(classifyRun([])).toBe('ignore')
    expect(classifyRun([blind('skipped')])).toBe('ignore')
  })
  it('anything else ends the streak: conclusive green or red, a crash, a cancelled smoke, a smoke success with no blind job', () => {
    expect(classifyRun(GREEN_RUN)).toBe('stop')
    expect(classifyRun(RED_RUN)).toBe('stop')
    expect(classifyRun([smoke('cancelled'), blind('skipped')])).toBe('stop')
    expect(classifyRun([smoke('success')])).toBe('stop')
  })
})

describe('computeBlindStreak', () => {
  it('counts the current run: a first blind run is a streak of 1, no alert', async () => {
    const r = await streakOf([GREEN_RUN])
    expect(r).toMatchObject({ streak: 1, alert: false, since: at(0) })
  })

  it('alerts at the threshold: the current run plus one blind run before it', async () => {
    const two = await streakOf([BLIND_RUN, GREEN_RUN])
    expect(two).toMatchObject({ streak: 2, alert: true })
    // since = the oldest run of the streak
    expect(two.since).toBe(at(6))
    const three = await streakOf([BLIND_RUN, BLIND_RUN, GREEN_RUN])
    expect(three).toMatchObject({ streak: 3, alert: false, since: at(12) })
  })

  it('keeps counting past the threshold (a long outage reads "N in a row") but alerts only at multiples of it', async () => {
    const run = async (blindRuns: number) => streakOf([...Array(blindRuns - 1).fill(BLIND_RUN), RED_RUN])
    const expected: [number, boolean][] = [[1, false], [2, true], [3, false], [4, true], [5, false], [6, true], [7, false], [8, true], [9, false], [12, true]]
    for (const [streak, alert] of expected) expect(await run(streak), `streak ${streak}`).toMatchObject({ streak, alert })
  })

  it('a conclusive run in the middle breaks the streak, even when older runs were blind', async () => {
    // streak 2, not 4: the older blind runs do not count (2 is the threshold, so it alerts on the 2 it has)
    expect(await streakOf([BLIND_RUN, GREEN_RUN, BLIND_RUN, BLIND_RUN])).toMatchObject({ streak: 2, alert: true })
    expect(await streakOf([BLIND_RUN, RED_RUN, BLIND_RUN, BLIND_RUN])).toMatchObject({ streak: 2, alert: true })
    expect(await streakOf([BLIND_RUN, [smoke('cancelled')], BLIND_RUN, BLIND_RUN])).toMatchObject({ streak: 2, alert: true })
    expect(await streakOf([GREEN_RUN, BLIND_RUN, BLIND_RUN, BLIND_RUN])).toMatchObject({ streak: 1, alert: false })
  })

  describe('saturation (the walk reaches the end of a full page without a stop): once per Manila calendar day', () => {
    // A full page whose newest run is blind and created at `newestBlind`; the rest are older blind runs, so no stop is met.
    const fullPage = (newestBlind: string) => {
      const t0 = Date.parse(newestBlind)
      return Array.from({ length: RUN_LIST_SIZE }, (_, i) => ({ id: 100 + i, created_at: new Date(t0 - i * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z'), jobs: BLIND_RUN }))
    }
    const walk = (runs: ReturnType<typeof fullPage>, nowIso: string) =>
      computeBlindStreak({ runs, getJobs: async (r: { id: number }) => runs.find((x) => x.id === r.id)!.jobs, currentRunId: 999, now: () => Date.parse(nowIso) })

    it('an earlier blind run on the same PHT day: no alert; on an earlier PHT day: alert', async () => {
      // now = 2026-10-28 20:00 PHT (12:00Z)
      const same = await walk(fullPage('2026-10-28T02:00:00Z'), '2026-10-28T12:00:00Z') // 10:00 PHT, same day
      expect(same).toMatchObject({ saturated: true, alert: false })
      const yesterday = await walk(fullPage('2026-10-27T12:00:00Z'), '2026-10-28T12:00:00Z') // 20:00 PHT the day before
      expect(yesterday).toMatchObject({ saturated: true, alert: true })
      expect(yesterday.streak).toBe(RUN_LIST_SIZE + 1)
    })

    it('the day boundary is 16:00Z (midnight in Manila), not UTC midnight', async () => {
      // current run at 16:05Z = 00:05 PHT on the 29th
      expect(await walk(fullPage('2026-10-28T15:59:59Z'), '2026-10-28T16:05:00Z')).toMatchObject({ alert: true }) // 23:59:59 PHT the 28th
      expect(await walk(fullPage('2026-10-28T16:00:00Z'), '2026-10-28T16:05:00Z')).toMatchObject({ alert: false }) // 00:00:00 PHT the 29th: same day
      // 23:30Z the 28th and 00:30Z the 29th are both 07:30 / 08:30 PHT on the 29th: the SAME Manila day despite the UTC date change
      expect(await walk(fullPage('2026-10-28T23:30:00Z'), '2026-10-29T00:30:00Z')).toMatchObject({ alert: false })
      // 15:30Z and 17:30Z are both the 28th in UTC but 23:30 PHT the 28th vs 01:30 PHT the 29th
      expect(await walk(fullPage('2026-10-28T15:30:00Z'), '2026-10-28T17:30:00Z')).toMatchObject({ alert: true })
    })

    it('a saturated page of scheduled blind runs always has an earlier blind run, so the day rule can decide', async () => {
      // the newest earlier blind run is on the 27th and the current run on the 28th (PHT): alert
      const all = fullPage('2026-10-27T05:00:00Z')
      const r = await computeBlindStreak({ runs: all, getJobs: async (run: { id: number }) => all.find((x) => x.id === run.id)!.jobs, currentRunId: 999, now: () => Date.parse('2026-10-28T12:00:00Z') })
      expect(r).toMatchObject({ saturated: true, alert: true, streak: RUN_LIST_SIZE + 1 })
    })

    it('is not saturated when a stop ends the streak, or when the page is not full: the streak % threshold rule applies', async () => {
      const stopped = await streakOf([...Array(RUN_LIST_SIZE - 1).fill(BLIND_RUN), GREEN_RUN])
      // a full page that ends in a stop is exact: the multiple rule decides (30 % 2 == 0), not the per-day one
      expect(stopped).toMatchObject({ saturated: false, streak: RUN_LIST_SIZE, alert: RUN_LIST_SIZE % BLIND_THRESHOLD === 0 })
      expect(await streakOf([BLIND_RUN, BLIND_RUN, BLIND_RUN])).toMatchObject({ saturated: false, streak: 4, alert: true })
      expect(await streakOf([BLIND_RUN, BLIND_RUN])).toMatchObject({ saturated: false, streak: 3, alert: false })
    })
  })

  it('a rate-limited run that is red for a build failure neither counts nor resets the streak: down / red 429 / down reaches 2 (issue 2329)', async () => {
    expect(await downStreakOf([RED_429_RUN, DOWN_RUN])).toMatchObject({ streak: 2, alert: true })
    expect(await downStreakOf([DOWN_RUN, RED_429_RUN, DOWN_RUN])).toMatchObject({ streak: 3, alert: false, since: at(18) })
    // a red run that DID check production still ends it
    expect(await downStreakOf([RED_429_RUN, RED_RUN, DOWN_RUN])).toMatchObject({ streak: 1, alert: false })
  })

  it('a scheduled run whose smoke job was skipped neither counts nor breaks the streak', async () => {
    const r = await streakOf([BLIND_RUN, PREVIEW_RUN, BLIND_RUN, PREVIEW_RUN, PREVIEW_RUN, BLIND_RUN, GREEN_RUN])
    expect(r).toMatchObject({ streak: 4, alert: true, since: at(36) })
  })

  it('never counts the current run twice and reads jobs only until the streak ends', async () => {
    const runs = mkRuns([BLIND_RUN, GREEN_RUN, BLIND_RUN])
    const getJobs = vi.fn(async (run: { id: number }) => runs.find((x) => x.id === run.id)!.jobs)
    const withSelf = [{ id: 999, created_at: at(0), jobs: BLIND_RUN }, ...runs]
    const r = await computeBlindStreak({ runs: withSelf, getJobs, currentRunId: '999', now: () => NOW })
    expect(r.streak).toBe(2)
    expect(getJobs.mock.calls.map(([run]) => (run as { id: number }).id)).toEqual([100, 101])
  })

  it('orders runs newest first itself, whatever order the API returned', async () => {
    const runs = mkRuns([BLIND_RUN, BLIND_RUN, GREEN_RUN]).reverse()
    const byId = new Map(runs.map((r) => [r.id, r.jobs]))
    const r = await computeBlindStreak({ runs, getJobs: async (run: { id: number }) => byId.get(run.id)!, currentRunId: 999, now: () => NOW })
    expect(r.streak).toBe(3)
  })

  it('a job-list failure propagates (the shell turns it into "no alert")', async () => {
    await expect(computeBlindStreak({ runs: mkRuns([BLIND_RUN]), getJobs: async () => { throw new Error('403') }, currentRunId: 999, now: () => NOW })).rejects.toThrow('403')
  })
})

describe('formatBlindOutputs / blindSummary', () => {
  it('is single-line key=value text and the summary is empty unless alerting', () => {
    const on = formatBlindOutputs({ streak: 4, alert: true, since: '2026-10-27T00:00:00Z' })
    expect(on).toBe('streak=4\nalert=true\nsince=2026-10-27T00:00:00Z\nsummary=Production smoke could not check production for 4 runs in a row\n')
    const off = formatBlindOutputs({ streak: 2, alert: false, since: 's' })
    expect(off).toBe('streak=2\nalert=false\nsince=s\nsummary=\n')
    expect(blindSummary(9)).toBe('Production smoke could not check production for 9 runs in a row')
    expect(formatBlindOutputs({ streak: 31, alert: true, since: 's', saturated: true })).toContain('summary=Production smoke could not check production for at least 31 runs in a row\n')
  })
})

describe('createGh', () => {
  it('lists this workflow\'s completed SCHEDULED runs (one page) and a run\'s jobs through gh api', () => {
    const exec = vi.fn((_cmd: string, args: string[]) => (args[1].includes('/jobs') ? '{"jobs":[{"name":"a","conclusion":"success","extra":1,"steps":[{"name":"s","conclusion":"skipped","number":1}]},{"name":"b","conclusion":null}]}' : '{"workflow_runs":[{"id":5,"created_at":"c","status":"completed","x":1}]}'))
    const gh = createGh({ repo: 'o/r', env: { GH_TOKEN: 't' } as unknown as NodeJS.ProcessEnv, exec: exec as never })
    expect(gh.listRuns()).toEqual([{ id: 5, created_at: 'c' }])
    expect(exec.mock.calls[0][1]).toEqual(['api', 'repos/o/r/actions/workflows/prod-smoke.yml/runs?event=schedule&status=completed&per_page=30'])
    expect(gh.listJobs(5)).toEqual([{ name: 'a', conclusion: 'success', steps: [{ name: 's', conclusion: 'skipped' }] }, { name: 'b', conclusion: null, steps: [] }])
    expect(exec.mock.calls[1][1]).toEqual(['api', 'repos/o/r/actions/runs/5/jobs?per_page=100'])
  })
})

describe('main', () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), 'prod-smoke-blind-'))
    const out = join(dir, 'out'); const sum = join(dir, 'sum')
    writeFileSync(out, ''); writeFileSync(sum, '')
    return { out, sum, env: { GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: sum, GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', GITHUB_RUN_ID: '999' } as unknown as NodeJS.ProcessEnv }
  }
  const ghOf = (shapes: Job[][]) => {
    const runs = mkRuns(shapes)
    return { listRuns: () => runs.map(({ id, created_at }) => ({ id, created_at })), listJobs: (id: number) => runs.find((r) => r.id === id)!.jobs }
  }

  it('writes streak / alert / since to GITHUB_OUTPUT and a line to the step summary, exit 0', async () => {
    const { out, sum, env } = setup()
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      const code = await main({ env, deps: { gh: ghOf([BLIND_RUN, BLIND_RUN, BLIND_RUN, GREEN_RUN]) as never, now: () => NOW } })
      expect(code).toBe(0)
      expect(readFileSync(out, 'utf8')).toBe(`streak=4\nalert=true\nsince=${at(18)}\nsummary=Production smoke could not check production for 4 runs in a row\n`)
      expect(readFileSync(sum, 'utf8')).toContain('4 runs in a row')
    } finally {
      stdout.mockRestore()
    }
  })

  it('a gh failure logs, outputs alert=false and still exits 0 so this run stays a countable marker', async () => {
    const { out, env } = setup()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      const gh = { listRuns: () => { throw new Error('HTTP 403') }, listJobs: () => [] }
      const code = await main({ env, deps: { gh: gh as never, now: () => NOW } })
      expect(code).toBe(0)
      expect(readFileSync(out, 'utf8')).toContain('alert=false\n')
      expect(err.mock.calls[0][0]).toBe('[prod-smoke-blind] streak count failed')
    } finally {
      err.mockRestore(); stdout.mockRestore()
    }
  })

  it('missing GitHub env is the same safe failure, without touching gh', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'prod-smoke-blind-')), 'out')
    writeFileSync(out, '')
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      expect(await main({ env: { GITHUB_OUTPUT: out } as unknown as NodeJS.ProcessEnv })).toBe(0)
      expect(readFileSync(out, 'utf8')).toContain('alert=false\n')
    } finally {
      err.mockRestore(); stdout.mockRestore()
    }
  })
})

// The backend-down streak (issues 2178 / 2180): the same rule over another marker job. Mirrors the blind tests above.
const down = (conclusion: string): Job => ({ name: BACKEND_DOWN_JOB_NAME, conclusion })
const DOWN_RUN = [smoke('success'), down('success')]
const INCONCLUSIVE_RUN = BLIND_RUN // a blind run: its marker is the blind job, not the backend-down one
// a RED run whose sample still confirmed Supabase down (issue 2202): the smoke job failed, the marker job was skipped, and the
// smoke job's "confirmed down" step ran
const CONFIRMED_DOWN_STEP = { name: CONFIRMED_DOWN_STEP_NAME, conclusion: 'success' }
const RED_DOWN_RUN: Job[] = [{ ...smoke('failure'), steps: [{ name: 'Set up job', conclusion: 'success' }, CONFIRMED_DOWN_STEP] }, down('skipped')]
// a RED run that production rate-limited (HTTP 429 for the whole budget: Supabase was NOT checked) while the newest deployment has an
// unresolved build failure (issue 2329): the red outcome replaces 'inconclusive', so the blind job and the marker job are skipped and
// only the smoke job's "rate limited" step shows the run checked nothing about Supabase
const RATE_LIMITED_STEP = { name: RATE_LIMITED_STEP_NAME, conclusion: 'success' }
const RED_429_RUN: Job[] = [{ ...smoke('failure'), steps: [{ name: 'Set up job', conclusion: 'success' }, RATE_LIMITED_STEP] }, blind('skipped'), down('skipped')]
const downStreakOf = (shapes: Job[][], over: Record<string, unknown> = {}) => {
  const runs = mkRuns(shapes)
  const byId = new Map(runs.map((r) => [r.id, r.jobs]))
  return computeBlindStreak({ runs, getJobs: async (run: { id: number }) => byId.get(run.id) ?? [], currentRunId: 999, now: () => NOW, markerJobName: BACKEND_DOWN_JOB_NAME, ...over })
}

describe('backend-down streak: classifyRun with the backend-down marker', () => {
  it('a run whose backend-down job ran (any conclusion but skipped) is part of the streak', () => {
    for (const c of ['success', 'failure', 'cancelled']) expect(classifyRun([smoke('success'), down(c)], BACKEND_DOWN_JOB_NAME)).toBe('blind')
  })
  it('a skipped smoke is ignored; a conclusive green or red run, a crash or a cancelled smoke ends it', () => {
    expect(classifyRun(PREVIEW_RUN, BACKEND_DOWN_JOB_NAME)).toBe('ignore')
    expect(classifyRun([], BACKEND_DOWN_JOB_NAME)).toBe('ignore')
    expect(classifyRun(GREEN_RUN, BACKEND_DOWN_JOB_NAME)).toBe('stop')
    expect(classifyRun(RED_RUN, BACKEND_DOWN_JOB_NAME)).toBe('stop')
    expect(classifyRun([smoke('cancelled'), down('skipped')], BACKEND_DOWN_JOB_NAME)).toBe('stop')
    expect(classifyRun([smoke('success')], BACKEND_DOWN_JOB_NAME)).toBe('stop')
    expect(classifyRun([smoke('success'), down('skipped')], BACKEND_DOWN_JOB_NAME)).toBe('stop')
  })
  it('a run that proved nothing about Supabase recovering is ignored, not a stop (issue 2202): an inconclusive run (its blind job ran, any conclusion but skipped) and a red run whose sample confirmed Supabase down', () => {
    for (const c of ['success', 'failure', 'cancelled']) expect(classifyRun([smoke('success'), blind(c)], BACKEND_DOWN_JOB_NAME), `blind job ${c}`).toBe('ignore')
    expect(classifyRun(RED_DOWN_RUN, BACKEND_DOWN_JOB_NAME)).toBe('ignore')
    // only the step that RAN counts, and only on a run that did not count already (the marker job wins)
    expect(classifyRun([{ ...smoke('failure'), steps: [{ name: CONFIRMED_DOWN_STEP_NAME, conclusion: 'skipped' }] }, down('skipped')], BACKEND_DOWN_JOB_NAME)).toBe('stop')
    expect(classifyRun([{ ...smoke('success'), steps: [CONFIRMED_DOWN_STEP] }, down('success')], BACKEND_DOWN_JOB_NAME)).toBe('blind')
    // a red run that checked production and did not report Supabase down still ends the streak (no such step)
    expect(classifyRun([{ ...smoke('failure'), steps: [{ name: 'Set up job', conclusion: 'success' }] }, down('skipped')], BACKEND_DOWN_JOB_NAME)).toBe('stop')
  })
  it('a red run that production rate-limited (build failure + HTTP 429, nothing verified about Supabase) is ignored, not a stop (issue 2329); without that step it still ends the streak', () => {
    expect(classifyRun(RED_429_RUN, BACKEND_DOWN_JOB_NAME)).toBe('ignore')
    // over-ignoring guard: the same red run without the marker step checked production and is a stop; a skipped step does not count
    expect(classifyRun([{ ...smoke('failure'), steps: [{ name: 'Set up job', conclusion: 'success' }] }, blind('skipped'), down('skipped')], BACKEND_DOWN_JOB_NAME)).toBe('stop')
    expect(classifyRun([{ ...smoke('failure'), steps: [{ name: RATE_LIMITED_STEP_NAME, conclusion: 'skipped' }] }, blind('skipped'), down('skipped')], BACKEND_DOWN_JOB_NAME)).toBe('stop')
    // a crash and a cancelled smoke never ran the step, so they still end it; the marker job still wins
    expect(classifyRun([smoke('failure'), blind('skipped'), down('skipped')], BACKEND_DOWN_JOB_NAME)).toBe('stop')
    expect(classifyRun([smoke('cancelled'), blind('skipped'), down('skipped')], BACKEND_DOWN_JOB_NAME)).toBe('stop')
    expect(classifyRun([{ ...smoke('success'), steps: [RATE_LIMITED_STEP] }, down('success')], BACKEND_DOWN_JOB_NAME)).toBe('blind')
  })
  it('the blind streak is unchanged: a run with the confirmed-down step is not a blind run, and an inconclusive one still counts', () => {
    expect(classifyRun(RED_DOWN_RUN)).toBe('stop')
    expect(classifyRun(RED_429_RUN)).toBe('stop')
    expect(classifyRun(BLIND_RUN)).toBe('blind')
  })
  it('the two markers do not leak into each other, and the default marker is still the blind job (the blind tests above)', () => {
    expect(classifyRun(DOWN_RUN)).toBe('stop')
    expect(classifyRun(BLIND_RUN)).toBe('blind')
    expect(BACKEND_DOWN_JOB_NAME).not.toBe(BLIND_JOB_NAME)
  })
})

describe('backend-down streak: computeBlindStreak with the backend-down marker', () => {
  it('threshold 2, cadence 2 / 4 / 6 ...: a single backend-down run is a streak of 1, silent', async () => {
    expect(await downStreakOf([GREEN_RUN])).toMatchObject({ streak: 1, alert: false, since: at(0) })
    const expected: [number, boolean][] = [[1, false], [2, true], [3, false], [4, true], [5, false], [6, true], [8, true], [9, false]]
    for (const [streak, alert] of expected) expect(await downStreakOf([...Array(streak - 1).fill(DOWN_RUN), RED_RUN]), `streak ${streak}`).toMatchObject({ streak, alert })
    expect((await downStreakOf([DOWN_RUN, GREEN_RUN])).since).toBe(at(6))
  })

  it('a scheduled run that checked production and did not report Supabase down ends the streak: green (a real recovery), red, crashed, cancelled', async () => {
    for (const ender of [GREEN_RUN, RED_RUN, [smoke('failure')], [smoke('cancelled')]]) {
      expect(await downStreakOf([DOWN_RUN, ender, DOWN_RUN, DOWN_RUN])).toMatchObject({ streak: 2, alert: true })
      expect(await downStreakOf([ender, DOWN_RUN, DOWN_RUN])).toMatchObject({ streak: 1, alert: false })
    }
  })

  it('an inconclusive (HTTP 429) run or a red run with a confirmed-down sample neither counts nor resets the streak: down / 429 / down reaches 2 (issue 2202)', async () => {
    expect(await downStreakOf([INCONCLUSIVE_RUN, DOWN_RUN])).toMatchObject({ streak: 2, alert: true })
    expect(await downStreakOf([DOWN_RUN, INCONCLUSIVE_RUN, DOWN_RUN, INCONCLUSIVE_RUN])).toMatchObject({ streak: 3, alert: false, since: at(18) })
    expect(await downStreakOf([RED_DOWN_RUN, DOWN_RUN])).toMatchObject({ streak: 2, alert: true })
    expect(await downStreakOf([INCONCLUSIVE_RUN, RED_DOWN_RUN, DOWN_RUN, DOWN_RUN])).toMatchObject({ streak: 3, alert: false })
    // ignored runs are not the end of the streak either: a real recovery behind them still stops it
    expect(await downStreakOf([INCONCLUSIVE_RUN, GREEN_RUN, DOWN_RUN])).toMatchObject({ streak: 1, alert: false })
    expect(await downStreakOf([RED_DOWN_RUN, RED_RUN, DOWN_RUN])).toMatchObject({ streak: 1, alert: false })
  })

  it('a scheduled run whose smoke job was skipped neither counts nor breaks the streak; a flaky marker job still counts', async () => {
    expect(await downStreakOf([DOWN_RUN, PREVIEW_RUN, [smoke('success'), down('failure')], PREVIEW_RUN, GREEN_RUN])).toMatchObject({ streak: 3, alert: false, since: at(18) })
  })

  it('the blind marker does not count toward it, and the backend-down marker does not count toward the blind streak', async () => {
    expect(await downStreakOf([BLIND_RUN, BLIND_RUN])).toMatchObject({ streak: 1, alert: false })
    expect(await streakOf([DOWN_RUN, DOWN_RUN])).toMatchObject({ streak: 1, alert: false })
  })

  describe('saturation: once per Manila calendar day past one page', () => {
    const fullPage = (newest: string) => {
      const t0 = Date.parse(newest)
      return Array.from({ length: RUN_LIST_SIZE }, (_, i) => ({ id: 100 + i, created_at: new Date(t0 - i * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z'), jobs: DOWN_RUN }))
    }
    const walk = (runs: ReturnType<typeof fullPage>, nowIso: string) =>
      computeBlindStreak({ runs, getJobs: async (r: { id: number }) => runs.find((x) => x.id === r.id)!.jobs, currentRunId: 999, now: () => Date.parse(nowIso), markerJobName: BACKEND_DOWN_JOB_NAME })

    it('same PHT day: no alert; an earlier PHT day: alert, and the count is "at least"', async () => {
      expect(await walk(fullPage('2026-10-28T02:00:00Z'), '2026-10-28T12:00:00Z')).toMatchObject({ saturated: true, alert: false })
      const yesterday = await walk(fullPage('2026-10-27T12:00:00Z'), '2026-10-28T12:00:00Z')
      expect(yesterday).toMatchObject({ saturated: true, alert: true, streak: RUN_LIST_SIZE + 1 })
      expect(backendDownSummary(yesterday.streak, yesterday.saturated)).toContain('at least 31 scheduled runs in a row')
    })
    it('not saturated when a stop ends the streak or the page is short', async () => {
      expect(await downStreakOf([...Array(RUN_LIST_SIZE - 1).fill(DOWN_RUN), GREEN_RUN])).toMatchObject({ saturated: false, streak: RUN_LIST_SIZE })
      expect(await downStreakOf([DOWN_RUN, DOWN_RUN, DOWN_RUN])).toMatchObject({ saturated: false, streak: 4, alert: true })
    })
  })

  it('a job-list failure propagates (the shell turns it into "no alert")', async () => {
    await expect(downStreakOf([DOWN_RUN], { getJobs: async () => { throw new Error('403') } })).rejects.toThrow('403')
  })
})

describe('backend-down streak: summary and outputs', () => {
  it('says plainly that Supabase was down on N scheduled runs in a row, that a short outage never alerts, and what to check', () => {
    const t = backendDownSummary(4)
    expect(t).toContain('Production has reported Supabase down on 4 scheduled runs in a row')
    expect(t).toContain('a short outage never alerts')
    for (const w of ['Supabase status page', 'paused or billing-restricted', 'Vercel env']) expect(t, w).toContain(w)
    expect(t).toContain('NEXT_PUBLIC_SUPABASE_URL') // the real repository secret
    expect(t).not.toContain('SUPABASE_PROBE') // the step env name is not a secret the operator can set
    expect(t).not.toContain('\n')
    expect(backendDownSummary(999, true).length).toBeLessThanOrEqual(256) // it is the issue title (GitHub's limit), even saturated
  })
  it('formatBlindOutputs takes the summary function: single-line, empty unless alerting; the blind default is unchanged', () => {
    expect(formatBlindOutputs({ streak: 2, alert: true, since: 's' }, backendDownSummary)).toBe(`streak=2\nalert=true\nsince=s\nsummary=${backendDownSummary(2)}\n`)
    expect(formatBlindOutputs({ streak: 3, alert: false, since: 's' }, backendDownSummary)).toBe('streak=3\nalert=false\nsince=s\nsummary=\n')
    expect(formatBlindOutputs({ streak: 2, alert: true, since: 's' })).toContain('summary=Production smoke could not check production for 2 runs in a row')
    expect(STREAKS['backend-down'].issueLabel).toBe('prod-smoke-backend-down')
    expect(STREAKS.blind.issueLabel).toBe('prod-smoke-blind')
  })
})

describe('backend-down streak: main (scripts/prod-smoke-backend-down.mjs)', () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), 'prod-smoke-backend-down-'))
    const out = join(dir, 'out'); const sum = join(dir, 'sum')
    writeFileSync(out, ''); writeFileSync(sum, '')
    return { out, sum, env: { GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: sum, GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', GITHUB_RUN_ID: '999' } as unknown as NodeJS.ProcessEnv }
  }
  const ghOf = (shapes: Job[][]) => {
    const runs = mkRuns(shapes)
    return { listRuns: () => runs.map(({ id, created_at }) => ({ id, created_at })), listJobs: (id: number) => runs.find((r) => r.id === id)!.jobs }
  }

  it('counts the backend-down marker, writes the backend-down summary and a line naming its issue label, exit 0', async () => {
    const { out, sum, env } = setup()
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      const code = await mainBackendDown({ env, deps: { gh: ghOf([DOWN_RUN, DOWN_RUN, BLIND_RUN]) as never, now: () => NOW } })
      expect(code).toBe(0)
      expect(readFileSync(out, 'utf8')).toBe(`streak=3\nalert=false\nsince=${at(12)}\nsummary=\n`)
      expect(readFileSync(sum, 'utf8')).toContain('Production reported Supabase down this run (3 in a row')
    } finally {
      stdout.mockRestore()
    }
    const second = setup()
    const out2 = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      await mainBackendDown({ env: second.env, deps: { gh: ghOf([DOWN_RUN, GREEN_RUN]) as never, now: () => NOW } })
      expect(readFileSync(second.out, 'utf8')).toBe(`streak=2\nalert=true\nsince=${at(6)}\nsummary=${backendDownSummary(2)}\n`)
      expect(readFileSync(second.sum, 'utf8')).toContain('The `prod-smoke-backend-down` issue is filed or updated.')
    } finally {
      out2.mockRestore()
    }
  })

  it('the blind main is unaffected: the same runs read through the blind marker', async () => {
    const { out, env } = setup()
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      await main({ env, deps: { gh: ghOf([DOWN_RUN, DOWN_RUN]) as never, now: () => NOW } })
      expect(readFileSync(out, 'utf8')).toBe(`streak=1\nalert=false\nsince=${at(0)}\nsummary=\n`)
    } finally {
      stdout.mockRestore()
    }
  })

  it('a gh failure logs, outputs alert=false and still exits 0 so this run stays a countable marker; missing env is the same', async () => {
    const { out, env } = setup()
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      const gh = { listRuns: () => { throw new Error('HTTP 403') }, listJobs: () => [] }
      expect(await mainBackendDown({ env, deps: { gh: gh as never, now: () => NOW } })).toBe(0)
      expect(readFileSync(out, 'utf8')).toBe(`streak=1\nalert=false\nsince=${at(0)}\nsummary=\n`)
      expect(err.mock.calls[0][0]).toBe('[prod-smoke-backend-down] streak count failed')
      const bare = setup()
      expect(await mainBackendDown({ env: { GITHUB_OUTPUT: bare.out } as unknown as NodeJS.ProcessEnv })).toBe(0)
      expect(readFileSync(bare.out, 'utf8')).toContain('alert=false\n')
    } finally {
      err.mockRestore(); stdout.mockRestore()
    }
  })
})
