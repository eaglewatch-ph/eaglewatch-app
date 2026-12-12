// The SA-payroll nudge buttons (queue row + compliance matrix) must read and write
// the notification tables through the SERVICE-ROLE client.
//
// `notifications` is own-row-only under RLS (SELECT/UPDATE: auth.uid() = recipient_id)
// and `user_notification_preferences` is `auth.uid() = user_id`. A session client for an
// admin therefore reads back ONLY the admin's own rows: the "already nudged today" dedupe
// never sees the SA's earlier card (a second click / second admin re-sends) and the SA's
// opt-out is invisible (an SA who turned the reminder off still gets it, plus the email).
//
// The fakes here model that: the SESSION client is RLS-blind (no SA rows, no prefs) and
// the ADMIN client sees everything. Every authorization gate stays on the session path —
// only the notification reads/writes may move.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => {}),
  AUDIT_ACTIONS: { sa_payroll: { bulk_reviewed: 'x', nudged: 'y' } },
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => ({ allowed: true })),
  rateLimitError: () => ({ message: 'RATE' }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { userId: 'admin-1' } })),
}))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadOneEmployeePii: vi.fn(async () => ({ email: null })) }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-loader', () => ({ VIEW: 'v_sa_payroll_dmc_rows' }))
vi.mock('@/lib/notifications/registry', () => ({
  getNotificationMeta: async () => ({ enabled: true, channels: ['in_app'] }),
}))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: async () => ({ mode: 'legacy' }) }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: vi.fn(async () => ({ ok: true })) }))

const PERIOD = { id: 'per-1', period_code: '1426', start_date: '2020-01-01', end_date: '2020-01-15' }
let periodList: Array<typeof PERIOD> = [PERIOD]
// The strict twins: nudgeSaAllOwed must refuse (never send) when either input read is { ok: false }.
let periodsOk = true
let firstDatesOk = true
vi.mock('@/lib/sa-payroll/periods', () => ({
  readSaPeriods: vi.fn(async () => (periodsOk ? { ok: true, periods: periodList } : { ok: false })),
}))
vi.mock('@/lib/sa-payroll/roster', () => ({
  readFirstSoundoffDates: vi.fn(async () => (firstDatesOk ? { ok: true, dates: {} } : { ok: false })),
}))
vi.mock('@/lib/sa-payroll/ledger-batch', () => ({
  saLedgerPairKey: (p: { saId: string }) => p.saId,
}))
// The open-duty annotation comes from the shared strict scan (open-duty-counts); its own tests cover the counting.
const counts = vi.hoisted(() => ({ fn: vi.fn() }))
vi.mock('@/lib/sa-payroll/open-duty-counts', () => ({ openDutyCountsForPairs: counts.fn }))

type Call = { client: 'session' | 'admin'; table: string; op: 'select' | 'insert' }
/** DMC rows the (session-visible) v_sa_payroll_dmc_rows read returns. */
let dmcRows: Array<Record<string, unknown>> = []
let calls: Call[]
let inserts: Array<{ client: 'session' | 'admin'; row: Record<string, any> }>
let adminAvailable: boolean
/** Tables whose reads fail: 'error' = supabase-js `{ error }`, 'network' = `{ data: null, error: null, status: 0 }`. */
let failing: Record<string, 'error' | 'network'>
/** Rows only the service role can see (the SA's own notification cards). */
let hiddenNotificationRows: Array<{ related_guard_id: string; payload: Record<string, unknown> }>
/** The SA's stored prefs, visible only to the service role. */
let saPrefs: Record<string, boolean> | null

// A chainable, awaitable query stand-in. `data` = list result, `single` = maybeSingle().
function fakeClient(name: 'session' | 'admin') {
  const visible = (table: string) => {
    if (table === 'notifications') return name === 'admin' ? hiddenNotificationRows : []
    if (table === 'payroll_periods') return [{ id: PERIOD.id, dmc_submission_date: '2020-01-20' }]
    if (table === 'v_sa_payroll_dmc_rows') return dmcRows
    return []
  }
  const single = (table: string) => {
    if (table === 'user_notification_preferences') return name === 'admin' && saPrefs ? { prefs: saPrefs } : null
    if (table === 'employees') return { full_name: 'SA One', user_id: 'u-sa', linked_user_ids: [] }
    if (table === 'v_sa_payroll_dmc_rows') {
      return {
        sa_id: 'sa-1', sa_name: 'SA One', payroll_period_id: PERIOD.id, period_code: PERIOD.period_code,
        period_start: PERIOD.start_date, period_end: PERIOD.end_date, period_deadline: '2020-01-20',
        submitted_at: null, queue_status: 'draft',
      }
    }
    return null
  }
  return {
    from(table: string) {
      const q: any = new Proxy(function () {}, {
        get: (_t, p: string) => {
          if (p === 'then') {
            return (res: (v: unknown) => void) => {
              calls.push({ client: name, table, op: 'select' })
              const f = failing[table]
              if (f === 'error') return res({ data: null, error: { message: 'injected failure' }, status: 500 })
              if (f === 'network') return res({ data: null, error: null, status: 0 })
              res({ data: visible(table), error: null, status: 200 })
            }
          }
          if (p === 'maybeSingle') {
            return async () => {
              calls.push({ client: name, table, op: 'select' })
              const f = failing[table]
              if (f === 'error') return { data: null, error: { message: 'injected failure' }, status: 500 }
              if (f === 'network') return { data: null, error: null, status: 0 }
              return { data: single(table), error: null }
            }
          }
          if (p === 'insert') {
            return async (row: Record<string, any>) => {
              calls.push({ client: name, table, op: 'insert' })
              inserts.push({ client: name, row })
              return { error: null }
            }
          }
          return () => q
        },
        apply: () => q,
      })
      return q
    },
  }
}

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => fakeClient('session')) }))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: vi.fn(() => adminAvailable),
  createAdminClient: vi.fn(() => fakeClient('admin')),
}))

import { nudgeSaAboutDmc, nudgeSaAllOwed } from '@/app/dashboard/reports/admin/sa-payroll/queue-actions'
import { sendEmail } from '@/lib/notifications/email'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'
import { NUDGE_TEXT, NUDGE_STOPS_LOOP, classifyNudgeResult } from '@/lib/sa-payroll/nudge-outcome'

const NOTIF_TABLES = ['notifications', 'user_notification_preferences']
const onNotifTables = (client: Call['client']) =>
  calls.filter((c) => c.client === client && NOTIF_TABLES.includes(c.table))

beforeEach(() => {
  calls = []; inserts = []
  periodList = [PERIOD]; dmcRows = []
  adminAvailable = true
  periodsOk = true; firstDatesOk = true; failing = {}
  hiddenNotificationRows = []
  saPrefs = null
  vi.mocked(sendEmail).mockClear()
  counts.fn.mockReset()
  counts.fn.mockResolvedValue(new Map())
})

for (const [label, run] of [
  ['nudgeSaAboutDmc', () => nudgeSaAboutDmc('dmc-1')],
  ['nudgeSaAllOwed', () => nudgeSaAllOwed('sa-1')],
] as const) {
  describe(label, () => {
    it('reads the dedupe, reads the opt-out and inserts the card through the service-role client only', async () => {
      const res = await run()
      expect(res).toMatchObject({ ok: true })
      // the card is addressed to the SA's login, written by the admin client
      expect(inserts).toHaveLength(1)
      expect(inserts[0]).toMatchObject({ client: 'admin', row: { recipient_id: 'u-sa', related_guard_id: 'sa-1' } })
      // dedupe read-back + opt-out read + insert all on the admin client…
      expect(onNotifTables('admin').map((c) => `${c.table}:${c.op}`)).toEqual(
        expect.arrayContaining(['notifications:select', 'user_notification_preferences:select', 'notifications:insert']),
      )
      // …and NOTHING touches the notification tables on the session client
      expect(onNotifTables('session')).toEqual([])
    })

    it('keeps the authorization reads on the session client', async () => {
      await run()
      expect(calls.some((c) => c.client === 'session' && c.table === 'employees')).toBe(true)
    })

    it('refuses a second nudge the same day when the SA\'s earlier card is visible only to the service role', async () => {
      hiddenNotificationRows = [{ related_guard_id: 'sa-1', payload: { period_ids: [PERIOD.id] } }]
      const res = await run()
      expect(res).toMatchObject({ ok: false, error: expect.stringMatching(/already nudged today/i) })
      expect(inserts).toEqual([])
      expect(sendEmail).not.toHaveBeenCalled()
    })

    it('skips an SA who opted out (prefs visible only to the service role)', async () => {
      saPrefs = { 'sa_payroll.unsubmitted_nudge': false }
      const res = await run()
      expect(res).toMatchObject({ ok: false, error: expect.stringMatching(/turned this reminder off/i) })
      expect(inserts).toEqual([])
      expect(sendEmail).not.toHaveBeenCalled()
    })

    it.each([
      ['the opt-out read', { user_notification_preferences: 'network' }],
      ['the opt-out read (error)', { user_notification_preferences: 'error' }],
      ['the dedupe read', { notifications: 'network' }],
    ] as const)('%s lost: returns the fixed failure (never rejects), sends nothing', async (_n, fail) => {
      failing = { ...fail }
      const res = await run()
      expect(res).toEqual({ ok: false, error: NUDGE_TEXT.failed })
      expect(classifyNudgeResult(res)).toBe('failed')
      expect(inserts).toEqual([])
      expect(sendEmail).not.toHaveBeenCalled()
    })

    it('refuses with a short error and sends nothing when the admin client is unavailable', async () => {
      adminAvailable = false
      const res = await run()
      expect(res).toMatchObject({ ok: false, error: expect.stringMatching(/not available|unavailable/i) })
      expect(inserts).toEqual([])
      expect(onNotifTables('session')).toEqual([])
      expect(sendEmail).not.toHaveBeenCalled()
    })
  })
}

describe('nudgeSaAllOwed — open-duty annotation comes from the shared scan', () => {
  it('asks the scan once with ALL the SA\'s owed pairs and stores the counts in the card payload', async () => {
    counts.fn.mockResolvedValue(new Map([['sa-1', 3]]))
    const res = await nudgeSaAllOwed('sa-1')
    expect(res).toMatchObject({ ok: true })
    expect(counts.fn).toHaveBeenCalledTimes(1)
    const [, pairs] = counts.fn.mock.calls[0]
    expect(pairs).toEqual([{ saId: 'sa-1', periodStart: PERIOD.start_date, periodEnd: PERIOD.end_date }])
    expect(inserts[0].row.payload).toMatchObject({ open_duties: { [PERIOD.id]: 3 } })
  })

  it('scan unavailable (null) or throwing -> the plain copy: no open_duties on the card, the reminder still goes', async () => {
    for (const unavailable of [() => counts.fn.mockResolvedValue(null), () => counts.fn.mockRejectedValue(new Error('scan bug'))]) {
      inserts = []
      counts.fn.mockReset()
      unavailable()
      const res = await nudgeSaAllOwed('sa-1')
      expect(res).toMatchObject({ ok: true })
      expect(inserts).toHaveLength(1)
      expect(inserts[0].row.payload).not.toHaveProperty('open_duties')
    }
  })
})

describe('nudgeSaAllOwed — why the Open duties tab withholds "Remind" for a current-period duty', () => {
  it('an SA whose only open duty is in the CURRENT period (every finished period submitted) is told "nothing outstanding" and nothing is sent', async () => {
    const today = todayPHT()
    const CURRENT = { id: 'per-cur', period_code: 'cur', start_date: addDaysPHT(today, -3), end_date: addDaysPHT(today, 11) }
    periodList = [CURRENT, PERIOD]
    dmcRows = [{ id: 'dmc-1', sa_id: 'sa-1', period_start: PERIOD.start_date, period_end: PERIOD.end_date, review_status: 'approved', submitted_at: '2020-01-18T00:00:00Z' }]
    const res = await nudgeSaAllOwed('sa-1')
    expect(res).toEqual({ ok: false, error: NUDGE_TEXT.nothingOutstanding })
    expect(inserts).toEqual([])
    expect(counts.fn).not.toHaveBeenCalled()
  })

  it('the classifier reads the action\'s own strings (so the bulk summary cannot drift from the copy)', async () => {
    adminAvailable = false
    expect(classifyNudgeResult(await nudgeSaAllOwed('sa-1'))).toBe('switched_off')
    adminAvailable = true
    hiddenNotificationRows = [{ related_guard_id: 'sa-1', payload: { period_ids: [PERIOD.id] } }]
    expect(classifyNudgeResult(await nudgeSaAllOwed('sa-1'))).toBe('already_today')
    hiddenNotificationRows = []
    saPrefs = { 'sa_payroll.unsubmitted_nudge': false }
    expect(classifyNudgeResult(await nudgeSaAllOwed('sa-1'))).toBe('opted_out')
    saPrefs = null
    expect(classifyNudgeResult(await nudgeSaAllOwed('sa-1'))).toBe('sent')
  })
})

describe('nudgeSaAllOwed — a failed input read refuses and sends nothing (never "nothing owed" / "no exemption")', () => {
  const REFUSED = { ok: false, error: NUDGE_TEXT.inputsUnavailable }
  const sentNothing = () => {
    expect(inserts).toEqual([])
    expect(sendEmail).not.toHaveBeenCalled()
    expect(counts.fn).not.toHaveBeenCalled()
    expect(onNotifTables('admin')).toEqual([])
  }

  it('the payroll-period list read fails -> inputs-unavailable, not "No elapsed payroll period"', async () => {
    periodsOk = false
    expect(await nudgeSaAllOwed('sa-1')).toEqual(REFUSED)
    sentNothing()
  })

  it('the first-sound-off read fails -> inputs-unavailable (a missing anchor would remind about pre-data periods)', async () => {
    firstDatesOk = false
    expect(await nudgeSaAllOwed('sa-1')).toEqual(REFUSED)
    sentNothing()
  })

  for (const [kind, what] of [['error', 'errors'], ['network', 'fails at the network (status 0, no error object)']] as const) {
    it(`the DMC-evidence read ${what} -> inputs-unavailable (it would remind for periods already submitted)`, async () => {
      failing = { v_sa_payroll_dmc_rows: kind }
      expect(await nudgeSaAllOwed('sa-1')).toEqual(REFUSED)
      sentNothing()
    })

    it(`the deadline read ${what} -> inputs-unavailable`, async () => {
      failing = { payroll_periods: kind }
      expect(await nudgeSaAllOwed('sa-1')).toEqual(REFUSED)
      sentNothing()
    })
  }

  for (const [kind, what] of [['error', 'errors'], ['network', 'fails at the network (status 0, no error object)']] as const) {
    it(`the employee read ${what} -> inputs-unavailable (no recipient / name to send to)`, async () => {
      failing = { employees: kind }
      expect(await nudgeSaAllOwed('sa-1')).toEqual(REFUSED)
      sentNothing()
    })
  }

  it('the refusal classifies as inputs_unavailable, which stops the bulk loop', async () => {
    periodsOk = false
    const outcome = classifyNudgeResult(await nudgeSaAllOwed('sa-1'))
    expect(outcome).toBe('inputs_unavailable')
    expect(NUDGE_STOPS_LOOP.has(outcome)).toBe(true)
  })

  it('all reads healthy -> the reminder still goes (success path unchanged)', async () => {
    expect(await nudgeSaAllOwed('sa-1')).toMatchObject({ ok: true })
    expect(inserts).toHaveLength(1)
  })
})

// FU-10: the DMC view read is a strict reader and its error text never reaches the toast (house rule S).
describe('nudgeSaAboutDmc — the DMC row read fails', () => {
  it.each([
    ['a query error', 'error'],
    ['a lost response', 'network'],
  ] as const)('%s: the fixed failure sentence, never the DB message, nothing sent', async (_n, kind) => {
    failing = { v_sa_payroll_dmc_rows: kind }
    const res = await nudgeSaAboutDmc('dmc-1')
    expect(res).toEqual({ ok: false, error: NUDGE_TEXT.failed })
    expect(JSON.stringify(res)).not.toContain('injected failure')
    expect(inserts).toEqual([])
  })
})
