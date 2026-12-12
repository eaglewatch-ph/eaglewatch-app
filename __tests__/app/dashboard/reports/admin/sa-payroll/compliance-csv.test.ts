// Compliance CSV (Task 9): the export action runs the SAME loadComplianceView as the page, every cell on screen is exported,
// a failed input/scan read is an ERROR (never an empty file), and the cells go through the real csv-export escaping.
// The real loaders, scan and view builder run over the in-memory double; only auth, the clock and next/* are mocked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { memorySupabase, FIRST_SOUNDOFF_FAILS, type InjectedFailure } from '@/__tests__/lib/sa-payroll/helpers/memory-supabase'
import { uuid } from '@/__tests__/lib/sa-payroll/helpers/sa-windows'

vi.spyOn(console, 'error').mockImplementation(() => {})
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))

const ADMIN = {
  userId: 'user-1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
  classifications: ['operations'], isActive: true, managerClassifications: [], restrictions: new Set<string>(),
}
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => ADMIN),
}))
let db: unknown
let adminDb: unknown = null
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => db) }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => adminDb !== null), createAdminClient: vi.fn(() => adminDb) }))

import { exportComplianceRows } from '@/app/dashboard/reports/admin/sa-payroll/export-actions'
import { loadComplianceView } from '@/app/dashboard/reports/admin/sa-payroll/compliance/compliance-load'
import { COMPLIANCE_CSV_COLUMNS, type ComplianceCsvRow } from '@/app/dashboard/reports/admin/sa-payroll/compliance/compliance-csv'
import { parseComplianceParams } from '@/lib/sa-payroll/compliance-view'
import { toCsvString } from '@/lib/dashboard/csv-export'
import { UNSUBMITTED_NUDGE_KIND } from '@/lib/sa-payroll/unsubmitted-shared'

// Exported on 2026-10-08 (04:00 UTC = noon PHT).
const TODAY = '2026-10-08'
const NOW = Date.parse('2026-10-08T04:00:00Z')
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW); adminDb = null })
afterEach(() => { vi.useRealTimers() })

// c0 current; c1 deadline 10-05 (3 days late); c2 deadline 10-07 (1 day late); c3 deadline in the FUTURE (owed, not overdue);
// c4 no deadline; c5/c6 old deadlines. Every window exists twice (batch 2 canonical, batch 1 the twin with id 100+k).
const WIN: Array<[string, string, string, string | null]> = [
  ['c0', '2026-10-01', '2026-10-15', null],
  ['c1', '2026-09-16', '2026-09-30', '2026-10-05'],
  ['c2', '2026-09-01', '2026-09-15', '2026-10-07'],
  ['c3', '2026-08-16', '2026-08-31', '2026-10-09'],
  ['c4', '2026-08-01', '2026-08-15', null],
  ['c5', '2026-07-16', '2026-07-31', '2026-09-01'],
  ['c6', '2026-07-01', '2026-07-15', '2026-08-01'],
]
const periods = () => WIN.flatMap(([code, s, e, d], k) => [
  { id: uuid(k), period_code: code, start_date: s, end_date: e, dmc_submission_date: d, payroll_batches: { batch_number: 2 } },
  { id: uuid(100 + k), period_code: code, start_date: s, end_date: e, dmc_submission_date: d, payroll_batches: { batch_number: 1 } },
])
const emp = (id: string, name: string) => ({ position: 'Security Assistant', employees: { id, full_name: name, user_id: null, employee_type: 'sa', status: 'on_duty' } })
const so = (id: string, saId: string, at: string, type: 'start' | 'end') => ({ id, sa_id: saId, submitted_at: at, type, status: 'on_duty', shift: 'DS', deleted_at: null })
const dmc = (id: string, saId: string, s: string, e: string, status: 'approved' | 'draft' | 'pending') => ({
  id, sa_id: saId, period_start: s, period_end: e, review_status: status, submitted_at: status === 'draft' ? null : '2026-09-01T00:00:00Z', reviewed_at: null,
})
// Ana: filed in January (nothing pre-data); draft DMC for c1; approved c5/c6; an orphan End inside c1 (1 open duty); last sound-off 09-20.
// Ben: first sound-off 08-20 so c4..c6 are PRE-DATA; submitted c2.   Cy: approved every finished period (no gaps).
const tables = (ana = 'Ana Cruz') => ({
  detachment_supervisors: [emp('sa-1', ana), emp('sa-2', 'Ben Rodel'), emp('sa-3', 'Cy Dela Cruz')],
  payroll_periods: periods(),
  v_sa_payroll_dmc_rows: [
    dmc('dmc-ana-c1', 'sa-1', '2026-09-16', '2026-09-30', 'draft'),
    dmc('dmc-ana-c5', 'sa-1', '2026-07-16', '2026-07-31', 'approved'), dmc('dmc-ana-c6', 'sa-1', '2026-07-01', '2026-07-15', 'approved'),
    dmc('dmc-ben-c2', 'sa-2', '2026-09-01', '2026-09-15', 'pending'),
    ...WIN.slice(1).map(([code, s, e]) => dmc(`dmc-cy-${code}`, 'sa-3', s, e, 'approved')),
  ],
  sa_soundoffs: [
    so('a1', 'sa-1', '2026-01-05T00:00:00Z', 'start'), so('a2', 'sa-1', '2026-01-05T08:00:00Z', 'end'),
    so('a-orphan', 'sa-1', '2026-09-20T02:00:00Z', 'end'),
    so('b1', 'sa-2', '2026-08-20T00:00:00Z', 'start'), so('b2', 'sa-2', '2026-08-20T08:00:00Z', 'end'),
    so('c1', 'sa-3', '2026-01-05T00:00:00Z', 'start'), so('c2', 'sa-3', '2026-01-05T08:00:00Z', 'end'),
  ],
})
const world = (fail: InjectedFailure[] = [], t: Record<string, Record<string, unknown>[]> = tables()) => memorySupabase(t, { fail }).client

const find = (rows: ComplianceCsvRow[], sa: string, period: string) => {
  const r = rows.find((x) => x.saName.startsWith(sa) && x.period === period)
  if (!r) throw new Error(`no row ${sa}/${period}`)
  return r
}
const MSG = /Couldn.t load payroll data right now — try again in a moment\./

describe('exportComplianceRows — the exact set on screen (test 1)', () => {
  it('gaps=1: exports every cell of exactly the SA rows + periods the page view returns — Cy (no gaps) and the current period are in neither', async () => {
    db = world()
    const rows = await exportComplianceRows({ window: '12', gaps: '1' })
    const load = await loadComplianceView(db as never, { params: parseComplianceParams({ window: '12', gaps: '1' }), today: TODAY, nowMs: NOW })
    if (load.status !== 'ok') throw new Error('expected ok')
    const screenSas = load.view.rows.map((r) => load.inputs.roster.find((s) => s.id === r.saId)!.full_name)
    expect([...new Set(rows.map((r) => r.saName))].sort()).toEqual([...screenSas].sort())
    expect([...new Set(rows.map((r) => r.saName))].sort()).toEqual(['Ana Cruz', 'Ben Rodel'])
    for (const name of ['Ana Cruz', 'Ben Rodel']) {
      expect(rows.filter((r) => r.saName === name).map((r) => r.period)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5', 'c6'])   // newest first, ALL statuses, no current period
    }
    expect(rows).toHaveLength(12)
  })
  it('worst-first order matches the screen (Ana has more outstanding periods than Ben)', async () => {
    db = world()
    const rows = await exportComplianceRows({ window: '12' })
    expect([...new Set(rows.map((r) => r.saName))]).toEqual(['Ana Cruz', 'Ben Rodel', 'Cy Dela Cruz'])
  })
  it('the default window is the six newest finished periods', async () => {
    db = world()
    expect((await exportComplianceRows({})).filter((r) => r.saName === 'Cy Dela Cruz')).toHaveLength(6)
  })
})

describe('exportComplianceRows — cell values', () => {
  it('pre-data cells are exported as `pre-data` with no open-duty count (test 2); approved/submitted cells are not owed → blank', async () => {
    db = world()
    const rows = await exportComplianceRows({ window: '12' })
    for (const p of ['c4', 'c5', 'c6']) expect(find(rows, 'Ben', p)).toMatchObject({ status: 'pre-data', openDuties: '', daysOverdue: '' })
    expect(find(rows, 'Ben', 'c2')).toMatchObject({ status: 'submitted', openDuties: '', daysOverdue: '' })
    expect(find(rows, 'Ana', 'c5')).toMatchObject({ status: 'approved', openDuties: '', daysOverdue: '' })
  })
  it('owed cells carry their open-duty count from the scan (Ana c1 has the orphan End; c2 has none)', async () => {
    db = world()
    const rows = await exportComplianceRows({ window: '12' })
    expect(find(rows, 'Ana', 'c1')).toMatchObject({ status: 'draft', openDuties: 1, onDutyNow: '' })
    expect(find(rows, 'Ana', 'c2')).toMatchObject({ status: 'missing', openDuties: 0 })
  })
  it('On duty now = yes for the cell holding a still-open night shift that crosses the period end (not counted in Open duties); other cells stay blank', async () => {
    // Ana started a night shift at 22:00 PHT on 09-30 (the last day of c1); the export runs at 10:00 PHT on 10-01, 12h later.
    const t = tables()
    t.sa_soundoffs.push(so('a-night', 'sa-1', '2026-09-30T14:00:00Z', 'start'))
    vi.setSystemTime(Date.parse('2026-10-01T02:00:00Z'))
    db = world([], t)
    const rows = await exportComplianceRows({ window: '12' })
    expect(find(rows, 'Ana', 'c1')).toMatchObject({ onDutyNow: 'yes', openDuties: 1 })   // the orphan End still counts; the live Start does not
    expect(find(rows, 'Ana', 'c2').onDutyNow).toBe('')
    expect(rows.filter((r) => r.onDutyNow === 'yes')).toHaveLength(1)
  })
  it('daysOverdue is POSITIVE: exported on 2026-10-08, a 2026-10-05 deadline → 3, a 2026-10-07 deadline → 1; future / no deadline / not owed → blank (test 4)', async () => {
    db = world()
    const rows = await exportComplianceRows({ window: '12' })
    expect(find(rows, 'Ana', 'c1')).toMatchObject({ deadline: '2026-10-05', daysOverdue: 3 })
    expect(find(rows, 'Ana', 'c2')).toMatchObject({ deadline: '2026-10-07', daysOverdue: 1 })
    expect(find(rows, 'Ana', 'c3')).toMatchObject({ deadline: '2026-10-09', daysOverdue: '' })   // owed, not yet due
    expect(find(rows, 'Ana', 'c4')).toMatchObject({ deadline: '', daysOverdue: '' })             // owed, no deadline
    expect(find(rows, 'Ana', 'c5').daysOverdue).toBe('')                                          // approved, deadline long past
  })
  it('days since last sound-off is per SA (Ana 09-20 → 18)', async () => {
    db = world()
    const rows = await exportComplianceRows({ window: '12' })
    expect(find(rows, 'Ana', 'c1').daysSinceLastSoundoff).toBe(18)
    expect(find(rows, 'Ana', 'c6').daysSinceLastSoundoff).toBe(18)   // the same value on every cell of the SA
    expect(find(rows, 'Ben', 'c1').daysSinceLastSoundoff).toBe(49)   // 2026-08-20 → 2026-10-08
  })
  it('a failed last-sound-off read is `unknown` per SA, not blank and not a rejection', async () => {
    // the last-sound-off read is the per-SA eq read ordered newest-first (the first-sound-off anchor is the batched sa_first_soundoff_dates RPC, not an eq read)
    db = world([{ table: 'sa_soundoffs', when: ({ filters, orders }) => filters.some(([op]) => op === 'eq') && orders[0]?.[0] === 'submitted_at' && orders[0][1] === false }])
    const rows = await exportComplianceRows({ window: '12' })
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every((r) => r.daysSinceLastSoundoff === 'unknown')).toBe(true)
  })
})

describe('exportComplianceRows — last refused Submit and last reminder (test 5)', () => {
  const adminWorld = () => memorySupabase({
    audit_log: [{ created_at: '2026-09-25T02:00:00Z', resource_id: 'dmc-ana-c1', resource_type: 'sa_payroll_dmcs', action: 'sa_payroll.submit_refused', open_duty_count: 2 }],
    notifications: [
      { related_guard_id: 'sa-1', created_at: '2026-10-02T01:00:00Z', kind: UNSUBMITTED_NUDGE_KIND, period_ids: [uuid(101)] },   // the NONCANONICAL twin id of c1
      { related_guard_id: 'sa-1', created_at: '2026-10-06T01:00:00Z', kind: UNSUBMITTED_NUDGE_KIND, period_ids: [uuid(1), uuid(2)] },   // canonical ids of c1 and c2
      { related_guard_id: 'sa-1', created_at: '2026-10-03T01:00:00Z', kind: UNSUBMITTED_NUDGE_KIND, period_ids: [uuid(103)] },   // c3, carried ONLY by the noncanonical twin id
      { related_guard_id: 'sa-2', created_at: '2026-10-07T01:00:00Z', kind: 'something.else', period_ids: [uuid(1)] },
    ],
  }).client
  it('last refused Submit comes from the twin window (the draft DMC) with the open count; last reminder matches EITHER twin id, newest wins', async () => {
    db = world(); adminDb = adminWorld()
    const rows = await exportComplianceRows({ window: '12' })
    expect(find(rows, 'Ana', 'c1')).toMatchObject({ lastRefusedSubmit: '2026-09-25T02:00:00Z', refusedOpenCount: 2, refusalsKnown: true, lastReminder: '2026-10-06T01:00:00Z', remindersKnown: true })
    expect(find(rows, 'Ana', 'c2')).toMatchObject({ lastRefusedSubmit: '', lastReminder: '2026-10-06T01:00:00Z' })
    expect(find(rows, 'Ana', 'c3')).toMatchObject({ lastReminder: '2026-10-03T01:00:00Z' })   // matched through the twin id alone
    expect(find(rows, 'Ana', 'c4')).toMatchObject({ lastReminder: '' })
    expect(find(rows, 'Ben', 'c1')).toMatchObject({ lastRefusedSubmit: '', lastReminder: '' })   // a different kind of notification is not a reminder
  })
  it('no admin client → refusals and reminders are UNKNOWN, rendered "Refusals unknown" / "Unknown", never blank', async () => {
    db = world(); adminDb = null
    const rows = await exportComplianceRows({ window: '12' })
    expect(rows.every((r) => !r.refusalsKnown && !r.remindersKnown)).toBe(true)
    const csv = toCsvString(rows, COMPLIANCE_CSV_COLUMNS).split('\n')
    const header = csv[0].split(',')
    const cells = csv[1].split(',')
    expect(cells[header.indexOf('Last refused Submit')]).toBe('Refusals unknown')
    expect(cells[header.indexOf('Last reminder')]).toBe('Unknown')
  })
  it('a failed twin-id read turns ONLY the Last-reminder cells into Unknown — the export still resolves (it is not an input)', async () => {
    db = world([{ table: 'payroll_periods', when: ({ filters }) => filters.some(([op, a]) => op === 'in' && a[0] === 'start_date') }])
    adminDb = adminWorld()
    const rows = await exportComplianceRows({ window: '12' })
    expect(rows.length).toBe(18)
    expect(rows.every((r) => !r.remindersKnown && r.lastReminder === '')).toBe(true)
    expect(rows.every((r) => r.refusalsKnown)).toBe(true)
  })
  it('a failed audit_log / notifications read is unknown for that column only', async () => {
    db = world()
    adminDb = memorySupabase({ audit_log: [], notifications: [] }, { fail: [{ table: 'audit_log' }] }).client
    const a = await exportComplianceRows({ window: '12' })
    expect(a.every((r) => !r.refusalsKnown && r.remindersKnown)).toBe(true)
    adminDb = memorySupabase({ audit_log: [], notifications: [] }, { fail: [{ table: 'notifications' }] }).client
    const b = await exportComplianceRows({ window: '12' })
    expect(b.every((r) => r.refusalsKnown && !r.remindersKnown)).toBe(true)
  })
})

describe('exportComplianceRows — correction requests waiting', () => {
  const req = (id: string, saId: string, targetAt: string | null) => ({
    id, sa_id: saId, soundoff_id: 'so-' + id, kind: 'add_end', status: 'requested', requested_at: '2026-10-01T00:00:00Z', target_snapshot: targetAt ? { submitted_at: targetAt } : {},
  })
  const adminWith = (corrections: Record<string, unknown>[], fail: InjectedFailure[] = []) =>
    memorySupabase({ sa_soundoff_corrections: corrections, audit_log: [], notifications: [] }, { fail }).client
  it('counts, per exported cell, the waiting requests whose target falls in THAT period (Ana c1 = Sep 16-30), for that SA only', async () => {
    db = world()
    adminDb = adminWith([req('a', 'sa-1', '2026-09-20T02:00:00Z'), req('b', 'sa-1', '2026-09-22T02:00:00Z'), req('c', 'sa-1', '2026-09-10T02:00:00Z'), req('d', 'sa-2', '2026-09-20T02:00:00Z'), req('e', 'sa-1', null)])
    const rows = await exportComplianceRows({ window: '12' })
    expect(find(rows, 'Ana', 'c1').correctionRequestsWaiting).toBe(2)
    expect(find(rows, 'Ana', 'c2').correctionRequestsWaiting).toBe(1)   // Sep 1-15
    expect(find(rows, 'Ana', 'c3').correctionRequestsWaiting).toBe(0)
    expect(find(rows, 'Ben', 'c1').correctionRequestsWaiting).toBe(1)
    expect(rows).toHaveLength(18)   // the set of rows is the on-screen set, with or without requests
  })
  it('16 Sep 00:30 PHT (15 Sep 16:30 UTC) is in c1 (Sep 16-30), not c2', async () => {
    db = world(); adminDb = adminWith([req('edge', 'sa-1', '2026-09-15T16:30:00Z')])
    const rows = await exportComplianceRows({ window: '12' })
    expect(find(rows, 'Ana', 'c1').correctionRequestsWaiting).toBe(1)
    expect(find(rows, 'Ana', 'c2').correctionRequestsWaiting).toBe(0)
  })
  it('no admin client, or a failed read → every cell says unknown (never 0), and the file still resolves', async () => {
    db = world(); adminDb = null
    expect((await exportComplianceRows({ window: '12' })).every((r) => r.correctionRequestsWaiting === 'unknown')).toBe(true)
    db = world(); adminDb = adminWith([], [{ table: 'sa_soundoff_corrections' }])
    expect((await exportComplianceRows({ window: '12' })).every((r) => r.correctionRequestsWaiting === 'unknown')).toBe(true)
  })
})

describe('exportComplianceRows — a failed read is an error, never an empty or half-read file (test 9)', () => {
  const CASES: Array<[string, () => InjectedFailure]> = [
    ['roster', () => ({ table: 'detachment_supervisors' })],
    ['periods', () => ({ table: 'payroll_periods', when: ({ filters }) => !filters.some(([op]) => op === 'in') })],
    ['deadlines', () => ({ table: 'payroll_periods', when: ({ filters }) => filters.some(([op, a]) => op === 'in' && a[0] === 'id') })],
    ['DMC rows', () => ({ table: 'v_sa_payroll_dmc_rows' })],
    ['first-sound-off anchor', () => FIRST_SOUNDOFF_FAILS],
  ]
  it.each(CASES)('an unreadable %s rejects with the "try again" message', async (_n, fail) => {
    db = world([fail()])
    await expect(exportComplianceRows({ window: '12' })).rejects.toThrow(MSG)
  })
  it('an unreadable open-duty SCAN rejects too (never an empty file, never "0 open duties")', async () => {
    db = world([{ table: 'sa_soundoffs', when: ({ filters }) => filters.some(([op]) => op === 'gte') }])
    await expect(exportComplianceRows({ window: '12' })).rejects.toThrow(/Couldn.t read sound-offs right now — try again/)
  })
  it('genuinely empty (no roster rows / no periods) resolves to [] — the reads succeeded', async () => {
    db = world([], { ...tables(), detachment_supervisors: [] })
    expect(await exportComplianceRows({})).toEqual([])
    db = world([], { ...tables(), payroll_periods: [] })
    expect(await exportComplianceRows({})).toEqual([])
  })
})

describe('COMPLIANCE_CSV_COLUMNS', () => {
  const row = (o: Partial<ComplianceCsvRow> = {}): ComplianceCsvRow => ({
    saName: 'Ana', period: 'c1', periodStart: '2026-09-16', periodEnd: '2026-09-30', status: 'draft', openDuties: 1, onDutyNow: '',
    deadline: '2026-10-05', daysOverdue: 3, lastRefusedSubmit: '', refusedOpenCount: '', refusalsKnown: true, lastReminder: '', remindersKnown: true,
    daysSinceLastSoundoff: 18, correctionRequestsWaiting: 0, ...o,
  })
  it('has the labelled columns in order', () => {
    expect(COMPLIANCE_CSV_COLUMNS.map((c) => c.label)).toEqual([
      'Security Assistant', 'Period', 'Period start', 'Period end', 'Status', 'Open duties', 'On duty now', 'DMC deadline', 'Days overdue',
      'Last refused Submit', 'Last reminder', 'Days since last sound-off', 'Correction requests waiting',
    ])
  })
  it('formula-looking cells are neutralised by the shared escape (= + - @) (test 6)', () => {
    const csv = toCsvString([row({ saName: '=HYPERLINK("http://x")', period: '+1' }), row({ saName: '-2+3' }), row({ saName: '@cmd' })], COMPLIANCE_CSV_COLUMNS)
    expect(csv).toContain(`"'=HYPERLINK(""http://x"")"`)
    expect(csv).toContain(`'+1`)
    expect(csv).toContain(`'-2+3`)
    expect(csv).toContain(`'@cmd`)
    expect(csv).not.toMatch(/(^|,|\n)[=+\-@]/)
  })
  it('times are rendered in PHT (test 7); the refusal carries its open count', () => {
    const csv = toCsvString([row({ lastRefusedSubmit: '2026-05-14T18:30:00Z', refusedOpenCount: 2, lastReminder: '2026-05-16T17:30:00Z' })], COMPLIANCE_CSV_COLUMNS).split('\n')[1]
    expect(csv).toContain('"May 15, 2026, 2:30 AM (2 open)"')
    expect(csv).toContain('"May 17, 2026, 1:30 AM"')
  })
  it('unknown states are spelled out, a known blank is blank, and a negative-looking value cannot appear', () => {
    const header = COMPLIANCE_CSV_COLUMNS.map((c) => c.label)
    const cell = (r: ComplianceCsvRow, label: string) => toCsvString([r], COMPLIANCE_CSV_COLUMNS).split('\n')[1].split(',')[header.indexOf(label)]
    expect(cell(row({ refusalsKnown: false }), 'Last refused Submit')).toBe('Refusals unknown')
    expect(cell(row({ remindersKnown: false }), 'Last reminder')).toBe('Unknown')
    expect(cell(row(), 'Last refused Submit')).toBe('')
    expect(cell(row(), 'Last reminder')).toBe('')
    expect(cell(row({ openDuties: 'unknown', daysSinceLastSoundoff: 'unknown' }), 'Open duties')).toBe('unknown')
    expect(cell(row({ daysSinceLastSoundoff: 'unknown' }), 'Days since last sound-off')).toBe('unknown')
  })
})
