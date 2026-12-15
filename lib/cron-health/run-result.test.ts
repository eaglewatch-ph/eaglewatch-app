import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Synthetic data only. The whole path of #1998: run result -> report -> decideAlertAction -> fire / dedup / clear on recovery.

const h = vi.hoisted(() => ({
  // public.cron_run_result_history: one row per run
  resultRows: [] as Record<string, unknown>[],
  resultError: null as unknown,
  resultThrows: false,
  // public.cron_run_results: the latest-call row (PK job_name; also what a run that started before the history migration left)
  legacyRows: [] as Record<string, unknown>[],
  legacyError: null as unknown,
  legacyThrows: false,
  // what the reader asked of each table (#2063): filters, order, limit; and whether the fake applies the range like the database does
  resultCalls: [] as string[],
  legacyCalls: [] as string[],
  honorRange: true,
  runs: [] as unknown[],
  settings: new Map<string, string>(),
  // what the DTR flag queue's backlog read reports as stuck (EW #70); null = healthy
  dtrStuck: null as { errors: number; firstSqlstate: string | null } | null,
  notify: vi.fn(async (_input: unknown) => ({ inAppExpected: true, inAppRowId: 'r1', emailSent: false })),
}))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    // a fake of the two queries the reader builds, awaited like a PostgREST builder: cron_run_result_history (eq / gte / lte / gt / order / limit) and
    // cron_run_results (eq / maybeSingle)
    from: (table: string) => {
      if (table === 'cron_run_results') {
        return {
          select: () => ({
            eq: (c: string, v: string) => {
              h.legacyCalls.push(`eq ${c} ${v}`)
              return {
                maybeSingle: async () => {
                  h.legacyCalls.push('maybeSingle')
                  if (h.legacyThrows) throw new Error('boom')
                  return { data: h.legacyError ? null : (h.legacyRows.find((r) => r.job_name === v) ?? null), error: h.legacyError }
                },
              }
            },
          }),
        }
      }
      if (table !== 'cron_run_result_history') throw new Error('unexpected table ' + table)
      return {
        select: () => {
          if (h.resultThrows) throw new Error('boom')
          const q = { job: '', from: '', to: '', minErrors: -Infinity, desc: false, limit: Infinity }
          const chain = {
            eq: (c: string, v: string) => { h.resultCalls.push(`eq ${c} ${v}`); q.job = v; return chain },
            gte: (c: string, v: string) => { h.resultCalls.push(`gte ${c} ${v}`); q.from = v; return chain },
            lte: (c: string, v: string) => { h.resultCalls.push(`lte ${c} ${v}`); q.to = v; return chain },
            gt: (c: string, v: number) => { h.resultCalls.push(`gt ${c} ${v}`); q.minErrors = v; return chain },
            order: (c: string, o: { ascending: boolean }) => { h.resultCalls.push(`order ${c} ${o.ascending ? 'asc' : 'desc'}`); q.desc = !o.ascending; return chain },
            limit: (n: number) => { h.resultCalls.push(`limit ${n}`); q.limit = n; return chain },
            then: (resolve: (v: { data: unknown; error: unknown }) => void) => {
              let rows = h.resultRows.filter((r) => r.job_name === q.job)
              if (h.honorRange) rows = rows.filter((r) => Date.parse(r.run_started_at as string) >= Date.parse(q.from) && Date.parse(r.run_started_at as string) <= Date.parse(q.to) && Number(r.errors) > q.minErrors)
              rows = [...rows].sort((a, b) => (Date.parse(b.run_started_at as string) - Date.parse(a.run_started_at as string)) * (q.desc ? 1 : -1)).slice(0, q.limit)
              resolve({ data: h.resultError ? null : rows, error: h.resultError })
            },
          }
          return chain
        },
      }
    },
  }),
}))
vi.mock('./backlog', () => ({ readBacklog: async (kind: string) => ({ suffix: '', stuck: kind === 'dtr-flags-queue' ? h.dtrStuck : null }) }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (i: unknown) => h.notify(i) }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ enabled: false }) }))

import { assessCronHealth } from './assess'
import { summarizePgCronRuns } from './pgcron'
import { partialFailureOf, partialFailureText, runResultRange, RUN_RESULT_READ_LIMIT, WINDOW_SLACK_MS } from './run-result'
import { MONITORED_CRONS, borrowedAutoReturn, definePgCron, doc201FreezeExpiredHistory, doc201MonthListText } from './registry'
import { readCronHealth } from './read'
import { runCronHealthWatchdog } from './watchdog'

const NOW = Date.parse('2026-11-14T02:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()
const RUN_START = NOW - 3600_000 // the last nightly run: 1 h ago, 5 s long (fresh for every pg_cron job)
const run = (startMs: number, status = 'succeeded') => ({
  status, start_time: iso(startMs), end_time: iso(startMs + 5000), return_message: null, duration_ms: 5000,
})
const result = (over: Record<string, unknown> = {}) => ({
  job_name: 'borrowed-auto-return', run_started_at: iso(RUN_START + 1000), run_finished_at: iso(RUN_START + 4000),
  returned: 3, skipped: 0, errors: 2, first_sqlstate: '55P03', ...over,
})

// A chainable fake of the client the watchdog and readCronHealth use.
function fakeClient() {
  const sb = {
    rpc: async (fn: string) =>
      fn === 'get_cron_job_recent_runs' ? { data: h.runs, error: null } : { data: [{ present: true, active: true, schedule: 'x' }], error: null },
    from: (_table: string) => ({
      select: () => ({
        in: async (_c: string, keys: string[]) => ({ data: keys.filter((k) => h.settings.has(k)).map((k) => ({ key: k, value: h.settings.get(k) })) }),
        eq: () => ({ maybeSingle: async () => ({ data: null }) }),
      }),
      upsert: async (rows: { key: string; value: string }[]) => { for (const r of rows) if (!h.settings.has(r.key) || r.key.includes('alert_state') || r.key.includes('last_alert')) h.settings.set(r.key, r.value); return { error: null } },
    }),
  }
  return sb as never
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  h.resultRows = [result()]
  h.resultError = null
  h.resultThrows = false
  h.legacyRows = []
  h.legacyError = null
  h.legacyThrows = false
  h.resultCalls = []
  h.legacyCalls = []
  h.honorRange = true
  h.runs = [run(RUN_START), run(RUN_START - 86_400_000)]
  h.settings = new Map()
  h.dtrStuck = null
  h.notify.mockClear()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

const borrowedReport = async () => (await readCronHealth(fakeClient())).find((r) => r.cron.key === 'borrowed-auto-return')!

describe('registry', () => {
  it('only borrowedAutoReturn, the 201 freeze and the two 7th-day reconcile jobs read a run result', () => {
    expect(borrowedAutoReturn).toMatchObject({ mode: 'pg_cron', runResult: true, jobName: 'borrowed-auto-return' })
    expect(doc201FreezeExpiredHistory).toMatchObject({ mode: 'pg_cron', runResult: true, jobName: 'doc201-freeze-expired-history', runResultText: doc201MonthListText })
    expect(MONITORED_CRONS.filter((c) => c.mode === 'pg_cron' && c.runResult).map((c) => c.key)).toEqual(['borrowed-auto-return', 'seven-day-reconcile', 'seven-day-reconcile-full', 'doc201-freeze-expired-history'])
    expect(borrowedAutoReturn).not.toHaveProperty('runResultText')
    expect(definePgCron({ key: 'x', label: 'X', schedule: '* * * * *' })).not.toHaveProperty('runResult')
  })
})

describe('assessCronHealth partialFailure', () => {
  const base = { nowMs: NOW, lastCronAtMs: NOW - 3600_000, consecutiveFailures: 0, staleHours: 30, failStreak: 2 }
  it('is failing; missing and never-ran still beat it; stale does not', () => {
    expect(assessCronHealth({ ...base, partialFailure: true })).toBe('failing')
    expect(assessCronHealth({ ...base, partialFailure: true, scheduled: false })).toBe('missing')
    expect(assessCronHealth({ ...base, lastCronAtMs: null, partialFailure: true })).toBe('ok')
    expect(assessCronHealth({ ...base, lastCronAtMs: NOW - 40 * 3600_000, partialFailure: true })).toBe('failing')
    expect(assessCronHealth({ ...base, partialFailure: false })).toBe('ok')
  })
})

describe('run window and result', () => {
  it('summarizePgCronRuns reports the newest SUCCEEDED run window, not an in-flight run', () => {
    const inflight = { status: 'running', start_time: iso(NOW - 1000), end_time: null, return_message: null }
    const s = summarizePgCronRuns([inflight, run(RUN_START)])
    expect(s.lastSucceededWindow).toEqual({ startMs: RUN_START, endMs: RUN_START + 5000 })
  })

  it('partialFailureOf: only a result inside the window with errors > 0 counts', () => {
    const w = { startMs: RUN_START, endMs: RUN_START + 5000 }
    expect(partialFailureOf(result(), w)).toEqual({ errors: 2, firstSqlstate: '55P03' })
    expect(partialFailureOf(result({ errors: 0 }), w)).toBeNull()
    expect(partialFailureOf(result({ errors: '3' }), w)?.errors).toBe(3)
    // a manual mid-day call: outside every pg_cron window
    expect(partialFailureOf(result({ run_started_at: iso(RUN_START + 6 * 3600_000) }), w)).toBeNull()
    // the result of an older run
    expect(partialFailureOf(result({ run_started_at: iso(RUN_START - 86_400_000) }), w)).toBeNull()
    expect(partialFailureOf(result({ run_started_at: 'junk' }), w)).toBeNull()
    expect(partialFailureOf(undefined, w)).toBeNull()
    expect(partialFailureOf(result(), null)).toBeNull()
  })

  describe('partialFailureOf with one row per run (#2063)', () => {
    const w = { startMs: RUN_START, endMs: RUN_START + 5000 }
    const scheduledFailing = result({ errors: 3, first_sqlstate: '55P03' })
    const manual = (afterMs: number, over: Record<string, unknown> = {}) => result({ run_started_at: iso(RUN_START + afterMs), errors: 0, first_sqlstate: null, ...over })

    it('a manual row NEWER than the failing scheduled row does not hide it', () => {
      expect(partialFailureOf([manual(6 * 3600_000), scheduledFailing], w)).toEqual({ errors: 3, firstSqlstate: '55P03' })
      expect(partialFailureOf([scheduledFailing, manual(6 * 3600_000)], w)).toEqual({ errors: 3, firstSqlstate: '55P03' })
      // many manual calls, before and after the run, in any order
      const many = [manual(-3600_000), manual(2 * 3600_000), scheduledFailing, manual(9 * 3600_000), manual(-7200_000)]
      expect(partialFailureOf(many, w)).toEqual({ errors: 3, firstSqlstate: '55P03' })
    })

    it('only manual rows (none inside the window) report nothing, even with errors', () => {
      expect(partialFailureOf([manual(6 * 3600_000, { errors: 5 }), manual(-3600_000, { errors: 2 })], w)).toBeNull()
    })

    it('two rows inside the window: the failing one wins over a clean one, either way round; two failing: the newest', () => {
      const earlier = result({ run_started_at: iso(RUN_START + 500), errors: 4, first_sqlstate: '40001' })
      const later = result({ run_started_at: iso(RUN_START + 2500), errors: 0, first_sqlstate: null })
      expect(partialFailureOf([earlier, later], w)).toEqual({ errors: 4, firstSqlstate: '40001' })
      expect(partialFailureOf([later, earlier], w)).toEqual({ errors: 4, firstSqlstate: '40001' })
      const laterFailing = result({ run_started_at: iso(RUN_START + 2500), errors: 1, first_sqlstate: '23514' })
      expect(partialFailureOf([earlier, laterFailing], w)).toEqual({ errors: 1, firstSqlstate: '23514' })
      expect(partialFailureOf([laterFailing, earlier], w)).toEqual({ errors: 1, firstSqlstate: '23514' })
      // both clean: nothing to report
      expect(partialFailureOf([later, result({ run_started_at: iso(RUN_START + 500), errors: 0, first_sqlstate: null })], w)).toBeNull()
    })

    it('an overlapping manual call (reversed completion order) never hides the failing row, whichever of the two failed', () => {
      // scheduled run starts 16:05:00 and fails 3 guards; a manual call starts 5 s later (inside the same pg_cron window) and is clean
      const sched = result({ run_started_at: iso(RUN_START), errors: 3, first_sqlstate: '55P03' })
      const manualClean = result({ run_started_at: iso(RUN_START + 5000), errors: 0, first_sqlstate: null })
      expect(partialFailureOf([sched, manualClean], w)).toEqual({ errors: 3, firstSqlstate: '55P03' })
      expect(partialFailureOf([manualClean, sched], w)).toEqual({ errors: 3, firstSqlstate: '55P03' })
      // the mirror: the in-window manual row has the errors and the scheduled row is clean
      const schedClean = result({ run_started_at: iso(RUN_START), errors: 0, first_sqlstate: null })
      const manualFailing = result({ run_started_at: iso(RUN_START + 5000), errors: 2, first_sqlstate: '40001' })
      expect(partialFailureOf([schedClean, manualFailing], w)).toEqual({ errors: 2, firstSqlstate: '40001' })
      expect(partialFailureOf([manualFailing, schedClean], w)).toEqual({ errors: 2, firstSqlstate: '40001' })
    })

    it('empty, unparsable and out-of-window rows report nothing; an unparsable row never shadows a good one', () => {
      expect(partialFailureOf([], w)).toBeNull()
      expect(partialFailureOf([result({ run_started_at: 'junk' }), result({ run_started_at: null })], w)).toBeNull()
      expect(partialFailureOf([result({ run_started_at: 'junk' }), scheduledFailing], w)).toEqual({ errors: 3, firstSqlstate: '55P03' })
      expect(partialFailureOf([manual(-86_400_000, { errors: 9 })], w)).toBeNull()
      expect(partialFailureOf([scheduledFailing], null)).toBeNull()
    })

    it('the slack: a row just outside the window by less than the slack counts, by more does not', () => {
      expect(partialFailureOf([result({ run_started_at: iso(RUN_START - WINDOW_SLACK_MS + 1) })], w)).not.toBeNull()
      expect(partialFailureOf([result({ run_started_at: iso(RUN_START - WINDOW_SLACK_MS - 1) })], w)).toBeNull()
      expect(partialFailureOf([result({ run_started_at: iso(RUN_START + 5000 + WINDOW_SLACK_MS + 1) })], w)).toBeNull()
    })

    it('runResultRange is the window widened by the slack, as ISO strings', () => {
      expect(runResultRange(w)).toEqual({ from: iso(RUN_START - WINDOW_SLACK_MS), to: iso(RUN_START + 5000 + WINDOW_SLACK_MS) })
    })
  })

  it('wording', () => {
    expect(partialFailureText({ errors: 2, firstSqlstate: '55P03' })).toBe('2 guards failed and were left for tomorrow (first error code 55P03)')
    expect(partialFailureText({ errors: 1, firstSqlstate: null })).toBe('1 guard failed and was left for tomorrow')
  })
})

describe('readCronHealth: borrowed auto-return', () => {
  it('a succeeded run whose own result has errors is failing, with the partial-failure detail', async () => {
    const r = await borrowedReport()
    expect(r.verdict).toBe('failing')
    expect(r.consecutiveFailures).toBe(0)
    expect(r.detail).toBe('2 guards failed and were left for tomorrow (first error code 55P03)')
    expect(r.partialFailure).toEqual({ errors: 2, firstSqlstate: '55P03' })
  })

  it('errors = 0 is ok', async () => {
    h.resultRows = [result({ errors: 0, first_sqlstate: null })]
    expect((await borrowedReport()).verdict).toBe('ok')
  })

  it('a result older than the last run, and a manual mid-day result, are ignored', async () => {
    h.resultRows = [result({ run_started_at: iso(RUN_START - 86_400_000 + 1000) })]
    expect((await borrowedReport()).verdict).toBe('ok')
    h.resultRows = [result({ run_started_at: iso(RUN_START + 2 * 3600_000) })]
    expect((await borrowedReport()).verdict).toBe('ok')
  })

  it('a manual row NEWER than the failing scheduled row does not hide it (#2063), whatever the database returns', async () => {
    const manualLater = result({ run_started_at: iso(RUN_START + 6 * 3600_000), errors: 0, first_sqlstate: null })
    h.resultRows = [result(), manualLater]
    const r = await borrowedReport()
    expect(r.verdict).toBe('failing')
    expect(r.partialFailure).toEqual({ errors: 2, firstSqlstate: '55P03' })
    // the reader does not rely on the database narrowing the rows: the same answer when every row comes back
    h.honorRange = false
    expect((await borrowedReport()).partialFailure).toEqual({ errors: 2, firstSqlstate: '55P03' })
  })

  it('only manual rows: ok (nothing to report), and the watchdog stays quiet', async () => {
    h.resultRows = [result({ run_started_at: iso(RUN_START + 6 * 3600_000), errors: 4 }), result({ run_started_at: iso(RUN_START - 3 * 3600_000), errors: 4 })]
    expect((await borrowedReport()).verdict).toBe('ok')
    h.honorRange = false
    expect((await borrowedReport()).verdict).toBe('ok')
    expect((await runCronHealthWatchdog(fakeClient())).fired).toBe(0)
  })

  it('two rows inside the newest window: a failing one decides, whichever is newer; both clean is ok', async () => {
    h.resultRows = [result({ run_started_at: iso(RUN_START + 500), errors: 2 }), result({ run_started_at: iso(RUN_START + 2500), errors: 0, first_sqlstate: null })]
    expect((await borrowedReport()).verdict).toBe('failing')
    expect((await borrowedReport()).partialFailure).toEqual({ errors: 2, firstSqlstate: '55P03' })
    h.resultRows = [result({ run_started_at: iso(RUN_START + 500), errors: 0, first_sqlstate: null }), result({ run_started_at: iso(RUN_START + 2500), errors: 2 })]
    expect((await borrowedReport()).verdict).toBe('failing')
    h.resultRows = [result({ run_started_at: iso(RUN_START + 500), errors: 0, first_sqlstate: null }), result({ run_started_at: iso(RUN_START + 2500), errors: 0, first_sqlstate: null })]
    expect((await borrowedReport()).verdict).toBe('ok')
  })

  it('an overlapping manual call (scheduled 16:05:00 errors 3, manual 16:05:05 errors 0, and the mirror) still reports the failure', async () => {
    h.resultRows = [result({ run_started_at: iso(RUN_START), errors: 3 }), result({ run_started_at: iso(RUN_START + 5000), errors: 0, first_sqlstate: null })]
    const r = await borrowedReport()
    expect(r.verdict).toBe('failing')
    expect(r.partialFailure).toEqual({ errors: 3, firstSqlstate: '55P03' })
    h.honorRange = false
    expect((await borrowedReport()).partialFailure).toEqual({ errors: 3, firstSqlstate: '55P03' })
    h.honorRange = true
    h.resultRows = [result({ run_started_at: iso(RUN_START), errors: 0, first_sqlstate: null }), result({ run_started_at: iso(RUN_START + 5000), errors: 2, first_sqlstate: '40001' })]
    expect((await borrowedReport()).partialFailure).toEqual({ errors: 2, firstSqlstate: '40001' })
  })

  it('more clean overlapping rows than the read limit never push the failing scheduled row out of the read (R2-B1)', async () => {
    const clean = Array.from({ length: RUN_RESULT_READ_LIMIT + 1 }, (_, i) => result({ run_started_at: iso(RUN_START + 100 + i * 100), errors: 0, first_sqlstate: null }))
    h.resultRows = [result({ run_started_at: iso(RUN_START), errors: 3 }), ...clean]
    const r = await borrowedReport()
    expect(r.verdict).toBe('failing')
    expect(r.partialFailure).toEqual({ errors: 3, firstSqlstate: '55P03' })
  })

  it('the reads are bounded: history = this job, the window range, failing rows only, newest first, a limit; latest = this job, one row (no unbounded table read)', async () => {
    await borrowedReport()
    // four jobs read a run result (borrowed auto-return, the 201 freeze, the two 7th-day reconcile jobs): each makes exactly the same bounded reads for its own job_name
    const bounded = (job: string) => [
      `eq job_name ${job}`,
      `gte run_started_at ${iso(RUN_START - WINDOW_SLACK_MS)}`,
      `lte run_started_at ${iso(RUN_START + 5000 + WINDOW_SLACK_MS)}`,
      'gt errors 0',
      'order run_started_at desc',
      `limit ${RUN_RESULT_READ_LIMIT}`,
    ]
    expect([...h.resultCalls].sort()).toEqual([...bounded('borrowed-auto-return'), ...bounded('doc201-freeze-expired-history'), ...bounded('seven-day-reconcile'), ...bounded('seven-day-reconcile-full')].sort())
    expect([...h.legacyCalls].sort()).toEqual(['eq job_name borrowed-auto-return', 'eq job_name doc201-freeze-expired-history', 'eq job_name seven-day-reconcile', 'eq job_name seven-day-reconcile-full', 'maybeSingle', 'maybeSingle', 'maybeSingle', 'maybeSingle'])
  })

  describe('the latest-call cron_run_results row beside the history (#2063, compatible transition)', () => {
    it('only the latest-call row exists (a run that started before the migration), in the window and failing: reported', async () => {
      h.resultRows = []
      h.legacyRows = [result({ errors: 3 })]
      const r = await borrowedReport()
      expect(r.verdict).toBe('failing')
      expect(r.partialFailure).toEqual({ errors: 3, firstSqlstate: '55P03' })
    })

    it('the latest-call row is clean (a later manual call) and the history has the failing scheduled run: reported', async () => {
      h.legacyRows = [result({ run_started_at: iso(RUN_START + 6 * 3600_000), errors: 0, first_sqlstate: null })]
      h.resultRows = [result({ errors: 2 })]
      expect((await borrowedReport()).partialFailure).toEqual({ errors: 2, firstSqlstate: '55P03' })
      // clean and inside the window too (an overlapping manual call)
      h.legacyRows = [result({ run_started_at: iso(RUN_START + 3000), errors: 0, first_sqlstate: null })]
      expect((await borrowedReport()).partialFailure).toEqual({ errors: 2, firstSqlstate: '55P03' })
    })

    it('a latest-call row outside every window (a manual call) is ignored, failing or not; both clean is ok', async () => {
      h.resultRows = []
      h.legacyRows = [result({ run_started_at: iso(RUN_START + 6 * 3600_000), errors: 5 })]
      expect((await borrowedReport()).verdict).toBe('ok')
      h.legacyRows = [result({ errors: 0, first_sqlstate: null })]
      expect((await borrowedReport()).verdict).toBe('ok')
    })

    it('the history read fails (error or throw) but the latest-call row is failing: still reported; the failure is logged with a constant text', async () => {
      h.legacyRows = [result({ errors: 4, first_sqlstate: '40001' })]
      h.resultError = { message: 'relation does not exist' }
      expect((await borrowedReport()).partialFailure).toEqual({ errors: 4, firstSqlstate: '40001' })
      expect(console.warn).toHaveBeenCalledWith('[cron-health] cron_run_result_history read failed; its partial failures are not reported')
      h.resultError = null
      h.resultThrows = true
      expect((await borrowedReport()).partialFailure).toEqual({ errors: 4, firstSqlstate: '40001' })
      expect(console.warn).toHaveBeenCalledWith('[cron-health] cron_run_result_history read threw; its partial failures are not reported')
    })

    it('the latest-call read fails (error or throw) but the history has the failure: still reported', async () => {
      h.legacyError = { message: 'boom' }
      expect((await borrowedReport()).partialFailure).toEqual({ errors: 2, firstSqlstate: '55P03' })
      expect(console.warn).toHaveBeenCalledWith('[cron-health] cron_run_results read failed; its partial failure is not reported')
      h.legacyError = null
      h.legacyThrows = true
      expect((await borrowedReport()).partialFailure).toEqual({ errors: 2, firstSqlstate: '55P03' })
    })

    it('both reads fail: fail-open (ok, as before), never a throw', async () => {
      h.resultError = { message: 'boom' }
      h.legacyError = { message: 'boom' }
      expect((await borrowedReport()).verdict).toBe('ok')
      h.resultError = null
      h.legacyError = null
      h.resultThrows = true
      h.legacyThrows = true
      expect((await borrowedReport()).verdict).toBe('ok')
    })

    it('more clean overlapping history rows than the read limit never hide the failure, with or without the latest-call row', async () => {
      const clean = Array.from({ length: RUN_RESULT_READ_LIMIT + 5 }, (_, i) => result({ run_started_at: iso(RUN_START + 100 + i * 100), errors: 0, first_sqlstate: null }))
      h.resultRows = [result({ run_started_at: iso(RUN_START), errors: 3 }), ...clean]
      h.legacyRows = [clean[0]]
      expect((await borrowedReport()).partialFailure).toEqual({ errors: 3, firstSqlstate: '55P03' })
      // the failure only in the latest-call row, hidden by nothing
      h.resultRows = clean
      h.legacyRows = [result({ run_started_at: iso(RUN_START), errors: 3 })]
      expect((await borrowedReport()).partialFailure).toEqual({ errors: 3, firstSqlstate: '55P03' })
    })
  })

  it('no succeeded pg_cron run: the table is not read and nothing is reported', async () => {
    h.runs = [{ status: 'failed', start_time: iso(RUN_START), end_time: iso(RUN_START + 5000), return_message: 'boom', duration_ms: 5000 }]
    const r = await borrowedReport()
    expect(h.resultCalls).toEqual([])
    expect(h.legacyCalls).toEqual([])
    expect(r.partialFailure).toBeNull()
  })

  it('a failed or throwing read is fail-open (ok, as before)', async () => {
    h.resultError = { message: 'boom' }
    expect((await borrowedReport()).verdict).toBe('ok')
    h.resultError = null
    h.resultRows = []
    expect((await borrowedReport()).verdict).toBe('ok')
  })
})

describe('readCronHealth: 201 freeze month-list wording (#2048)', () => {
  const freezeReport = async () => (await readCronHealth(fakeClient())).find((r) => r.cron.key === 'doc201-freeze-expired-history')!

  it('a lost month list reads "Month list not saved ..." not "1 guard failed and was left for tomorrow"', async () => {
    h.resultRows = [result({ job_name: 'doc201-freeze-expired-history', errors: 1, first_sqlstate: 'DL001' })]
    const r = await freezeReport()
    expect(r.verdict).toBe('failing')
    expect(r.detail).toBe('Month list not saved for 1 month (counts are safe)')
    expect(doc201MonthListText({ errors: 2, firstSqlstate: 'DL001' })).toBe('Month list not saved for 2 months (counts are safe)')
  })

  it('the borrowed auto-return keeps the guard wording', async () => {
    h.resultRows = [result({ job_name: 'doc201-freeze-expired-history', errors: 1, first_sqlstate: 'DL001' }), result()]
    expect((await borrowedReport()).detail).toBe('2 guards failed and were left for tomorrow (first error code 55P03)')
  })

  it('the page-the-owner alert uses the same wording', async () => {
    h.resultRows = [result({ job_name: 'doc201-freeze-expired-history', errors: 1, first_sqlstate: 'DL001' })]
    await runCronHealthWatchdog(fakeClient())
    const sent = h.notify.mock.calls.map((c) => c[0] as { title: string; body: string }).find((m) => m.title.startsWith('Expired 201 history freeze'))!
    expect(sent.title).toBe('Expired 201 history freeze: Month list not saved for 1 month (counts are safe)')
    expect(sent.body).toContain('finished but Month list not saved for 1 month (counts are safe)')
  })
})

describe('watchdog: fire, dedup, clear on recovery', () => {
  const alertState = () => h.settings.get(borrowedAutoReturn.alertStateKey)

  it('fires once with the partial-failure title and body, dedups the next pass, and clears when the next run has no errors', async () => {
    const first = await runCronHealthWatchdog(fakeClient())
    expect(first.fired).toBe(1)
    expect(h.notify).toHaveBeenCalledTimes(1)
    const sent = h.notify.mock.calls[0][0] as { title: string; body: string; payload: Record<string, unknown> }
    expect(sent.title).toBe('Borrowed auto-return: 2 guards failed and were left for tomorrow (first error code 55P03)')
    expect(sent.body).toBe('The Borrowed auto-return job finished but 2 guards failed and were left for tomorrow (first error code 55P03). Open Cron Health to investigate.')
    expect(sent.title).not.toMatch(/times in a row|keep failing/)
    expect(sent.payload).toMatchObject({ job: 'borrowed-auto-return', verdict: 'failing' })
    expect(alertState()).toBe('failing')

    // same episode: nothing more is sent
    const second = await runCronHealthWatchdog(fakeClient())
    expect(second.fired).toBe(0)
    expect(h.notify).toHaveBeenCalledTimes(1)

    // the next night's run is clean: the episode clears with a recovery notice
    const nextStart = RUN_START + 86_400_000
    vi.setSystemTime(NOW + 86_400_000)
    h.runs = [run(nextStart), run(RUN_START)]
    h.resultRows = [result({ run_started_at: iso(nextStart + 1000), errors: 0, first_sqlstate: null })]
    const third = await runCronHealthWatchdog(fakeClient())
    expect(third.cleared).toBe(1)
    expect(h.notify.mock.calls.map((c) => (c[0] as { title: string }).title)).toContain('✓ Borrowed auto-return recovered')
    expect(alertState()).toBe('ok')
  })

  it('another job reporting degraded never pages (and a manual mid-day result on the borrowed job does not either)', async () => {
    const hb = MONITORED_CRONS.find((c) => c.mode === 'heartbeat')!
    if (hb.mode !== 'heartbeat') throw new Error('expected a heartbeat cron')
    h.settings.set(hb.heartbeatKey, iso(NOW - 3600_000))
    h.settings.set(hb.statusKey, 'degraded')
    h.resultRows = [result({ run_started_at: iso(RUN_START + 2 * 3600_000) })]
    const out = await runCronHealthWatchdog(fakeClient())
    expect(out.fired).toBe(0)
    expect(h.notify).not.toHaveBeenCalled()
  })
})

describe('watchdog: a DTR flag queue key that fails every time (EW #70)', () => {
  const drainState = () => h.settings.get('cron.health.dtr-flags-drain.alert_state')

  it('every drain run SUCCEEDED but a site-day keeps failing: ONE alert with the error code, none on the next pass, a recovery notice once the key succeeds', async () => {
    // FAILS IF the queue is not read into the verdict: pg_cron records every run as succeeded, so the drain stays green while a site-day keeps stale flags
    h.resultRows = []
    h.dtrStuck = { errors: 1, firstSqlstate: 'P0001' }
    const first = await runCronHealthWatchdog(fakeClient())
    expect(first.fired).toBe(1)
    const sent = h.notify.mock.calls.map((c) => c[0] as { title: string; body: string }).filter((m) => m.title.startsWith('DTR flag queue drain'))
    expect(sent).toHaveLength(1)
    expect(sent[0].title).toBe('DTR flag queue drain: 1 site-day keeps failing the flag recompute (first error code P0001); its flags stay stale')
    expect(drainState()).toBe('failing')

    expect((await runCronHealthWatchdog(fakeClient())).fired).toBe(0)
    expect(h.notify).toHaveBeenCalledTimes(1)

    // the key succeeded (no failing key left): the episode clears by itself
    h.dtrStuck = null
    expect((await runCronHealthWatchdog(fakeClient())).cleared).toBe(1)
    expect(h.notify.mock.calls.map((c) => (c[0] as { title: string }).title)).toContain('✓ DTR flag queue drain recovered')
    expect(drainState()).toBe('ok')
  })
})

