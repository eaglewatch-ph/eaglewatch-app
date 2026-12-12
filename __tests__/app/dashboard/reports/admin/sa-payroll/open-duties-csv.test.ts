// Open duties CSV (Task 7): the export action calls the SAME loadOpenDutyView as the page, an unreadable scan/input is an ERROR
// (never an empty file), and the cells go through the real csv-export escaping. The real loaders, scan and builder run over the in-memory double.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { memorySupabase, FIRST_SOUNDOFF_FAILS, type InjectedFailure } from '@/__tests__/lib/sa-payroll/helpers/memory-supabase'
import { TODAY, uuid, twinRows } from '@/__tests__/lib/sa-payroll/helpers/sa-windows'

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
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => db) }))
let adminDb: unknown = null
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => adminDb !== null), createAdminClient: vi.fn(() => adminDb) }))

import { exportOpenDutyRows } from '@/app/dashboard/reports/admin/sa-payroll/export-actions'
import { loadOpenDutyView } from '@/app/dashboard/reports/admin/sa-payroll/open-duties/open-duty-view'
import { OPEN_DUTY_CSV_COLUMNS, type OpenDutyCsvRow } from '@/app/dashboard/reports/admin/sa-payroll/open-duties/open-duties-csv'
import { parseOpenDutyFilter } from '@/lib/sa-payroll/open-duty-filter'
import { toCsvString } from '@/lib/dashboard/csv-export'

const NOW = Date.parse('2026-08-20T04:00:00Z')
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW); adminDb = null })
afterEach(() => { vi.useRealTimers() })

const emp = (id: string, name: string) => ({ position: 'Security Assistant', employees: { id, full_name: name, user_id: null, employee_type: 'sa', status: 'on_duty' } })
const so = (id: string, saId: string, at: string, type: 'start' | 'end') =>
  ({ id, sa_id: saId, submitted_at: at, type, status: 'on_duty', shift: 'DS', deleted_at: null })
const anchor = (saId: string) => [so(`${saId}-a`, saId, '2026-01-05T00:00:00Z', 'start'), so(`${saId}-b`, saId, '2026-01-05T08:00:00Z', 'end')]

// sa-1: unpaired Start 07-20, orphan End 08-05. sa-2: orphan End 08-06 and a Start 8h ago (ON DUTY NOW: not an open duty).
const world = (fail: InjectedFailure[] = []) => memorySupabase({
  detachment_supervisors: [emp('sa-1', 'Ana'), emp('sa-2', 'Ben')],
  payroll_periods: twinRows(30),
  v_sa_payroll_dmc_rows: [],
  sa_soundoffs: [
    ...anchor('sa-1'), ...anchor('sa-2'),
    so('st-1', 'sa-1', '2026-07-20T02:00:00Z', 'start'),
    so('e-1', 'sa-1', '2026-08-05T02:00:00Z', 'end'),
    so('e-2', 'sa-2', '2026-08-06T02:00:00Z', 'end'),
    so('now-2', 'sa-2', '2026-08-19T20:00:00Z', 'start'),
  ],
}, { fail }).client

const idOf = (r: OpenDutyCsvRow) => r.soundoffPath.split('/').pop()
const pageIds = async (params: Record<string, string>) => {
  const v = await loadOpenDutyView(db as never, { filter: parseOpenDutyFilter(params), today: TODAY, nowMs: NOW })
  if (v.status !== 'ok') throw new Error(`expected ok, got ${v.status}`)
  return v.rows.map((r) => r.soundoffId)
}

describe('exportOpenDutyRows — parity with the page (test 1)', () => {
  it('a sa + kind filter exports exactly the soundoffs the page shows, and a row outside the filter is in neither', async () => {
    db = world()
    const params = { sa: 'sa-1', kind: 'unpaired_start', window: '24' }
    const onPage = await pageIds(params)
    const exported = (await exportOpenDutyRows(params)).map(idOf)
    expect(onPage).toEqual(['st-1'])
    expect(new Set(exported)).toEqual(new Set(onPage))
    expect(exported).not.toContain('e-1')
    expect(onPage).not.toContain('e-1')
  })
  it('unfiltered: every open duty, and the on-duty-now Start is NOT exported (test 4)', async () => {
    db = world()
    const exported = (await exportOpenDutyRows({ window: '24' })).map(idOf).sort()
    expect(exported).toEqual(['e-1', 'e-2', 'st-1'])
    expect(exported).not.toContain('now-2')
    expect(exported.sort()).toEqual((await pageIds({ window: '24' })).sort())
  })
})

describe('exportOpenDutyRows — a failed read is an error, never an empty file (test 2)', () => {
  it('an unreadable scan rejects ("try again"), it does not resolve to []', async () => {
    db = world([{ table: 'sa_soundoffs', when: ({ filters }) => filters.some(([op]) => op === 'gte') }])
    await expect(exportOpenDutyRows({ window: '24' })).rejects.toThrow(/try again/i)
  })
  it('unreadable INPUTS (periods) reject', async () => {
    db = world([{ table: 'payroll_periods' }])
    await expect(exportOpenDutyRows({ window: '24' })).rejects.toThrow(/try again/i)
  })
  it('unreadable INPUTS (first-sound-off anchor) reject', async () => {
    db = world([FIRST_SOUNDOFF_FAILS])
    await expect(exportOpenDutyRows({ window: '24' })).rejects.toThrow(/try again/i)
  })
  it('a period older than the 24 finished periods rejects and says why', async () => {
    db = world()
    await expect(exportOpenDutyRows({ period: uuid(126) })).rejects.toThrow(/older than the 24 finished periods/)
  })
  it('CURRENT-ONLY scope (nothing finished, an orphan End in the current period) exports that row — never [] and never a throw', async () => {
    db = memorySupabase({
      detachment_supervisors: [emp('sa-1', 'Ana')],
      payroll_periods: [
        { id: uuid(0), period_code: 'cur', start_date: '2026-08-16', end_date: '2026-08-31', dmc_submission_date: null, payroll_batches: { batch_number: 2 } },
        { id: uuid(50), period_code: 'fut', start_date: '2026-09-01', end_date: '2026-09-15', dmc_submission_date: null, payroll_batches: { batch_number: 2 } },
      ],
      v_sa_payroll_dmc_rows: [],
      sa_soundoffs: [so('e-now', 'sa-1', '2026-08-18T02:00:00Z', 'end')],
    }).client
    const rows = await exportOpenDutyRows({})
    expect(rows.map(idOf)).toEqual(['e-now'])
    expect(rows[0]).toMatchObject({ saName: 'Ana', periods: 'cur', kind: 'orphan_end', periodStatus: 'missing' })
  })
  it('an UNKNOWN period id exports the same unfiltered-by-period set the screen shows', async () => {
    db = world()
    const params = { period: uuid(777), window: '24' }
    const exported = (await exportOpenDutyRows(params)).map(idOf).sort()
    expect(exported).toEqual(['e-1', 'e-2', 'st-1'])
    expect(exported).toEqual((await pageIds(params)).sort())
  })
})

describe('OPEN_DUTY_CSV_COLUMNS', () => {
  const row = (o: Partial<OpenDutyCsvRow> = {}): OpenDutyCsvRow => ({
    saName: 'Ana', periods: 'c1', kind: 'unpaired_start', at: '2026-05-14T18:30:00Z', workDate: '2026-05-15', ageHours: 5.5,
    periodStatus: 'missing', soundoffPath: '/dashboard/reports/securityassistant/soundoff/s-1', likelyPartner: '', fixRequested: '', ...o,
  })
  it('has the ten labelled columns in order', () => {
    expect(OPEN_DUTY_CSV_COLUMNS.map((c) => c.label)).toEqual([
      'Security Assistant', 'Period(s)', 'Problem', 'Time (PHT)', 'Work date', 'Age (hours)', 'Period status', 'Sound-off', 'Likely late End / its Start', 'Fix requested',
    ])
  })
  it('formula-looking cells are neutralised by the shared escape (= + - @)', () => {
    const csv = toCsvString([row({ saName: '=HYPERLINK("http://x")', periods: '+1', likelyPartner: '@cmd' }), row({ saName: '-2+3' })], OPEN_DUTY_CSV_COLUMNS)
    expect(csv).toContain(`"'=HYPERLINK(""http://x"")"`)
    expect(csv).toContain(`'+1`)
    expect(csv).toContain(`'@cmd`)
    expect(csv).toContain(`'-2+3`)
    expect(csv).not.toMatch(/(^|,|\n)[=+\-@]/)
  })
  it('Time (PHT) is the PHT rendering of the instant (test 5), and Problem is the full kind label', () => {
    const csv = toCsvString([row()], OPEN_DUTY_CSV_COLUMNS).split('\n')[1]
    expect(csv).toContain('"May 15, 2026, 2:30 AM"')
    expect(csv).toContain('Start with no End within 24h')
  })
})

describe('exportOpenDutyRows — cell values', () => {
  it('age is in hours at the request instant, the link is a path, and an unpaired Start / orphan End within a week carry the partner hint', async () => {
    db = memorySupabase({
      detachment_supervisors: [emp('sa-1', 'Ana')],
      payroll_periods: twinRows(30),
      v_sa_payroll_dmc_rows: [],
      sa_soundoffs: [...anchor('sa-1'), so('st-1', 'sa-1', '2026-08-02T02:00:00Z', 'start'), so('e-1', 'sa-1', '2026-08-04T02:00:00Z', 'end')],
    }).client
    const rows = await exportOpenDutyRows({ window: '24' })
    const st = rows.find((r) => idOf(r) === 'st-1')!
    const en = rows.find((r) => idOf(r) === 'e-1')!
    expect(st.ageHours).toBe(Math.round(((NOW - Date.parse('2026-08-02T02:00:00Z')) / 3_600_000) * 10) / 10)
    expect(st.soundoffPath).toBe('/dashboard/reports/securityassistant/soundoff/st-1')
    expect(st.likelyPartner).toBe('Likely its late End, filed 2d later')
    expect(en.likelyPartner).toBe('Likely the late End of the Start 2d earlier')
  })
})

describe('exportOpenDutyRows — Fix requested column', () => {
  const adminWith = (rows: Record<string, unknown>[], fail: InjectedFailure[] = []) => memorySupabase({ sa_soundoff_corrections: rows }, { fail }).client
  const waiting = (id: string, soundoffId: string, requestedAt: string) => ({ id, sa_id: 'sa-1', soundoff_id: soundoffId, kind: 'add_end', status: 'requested', requested_at: requestedAt, target_snapshot: {} })
  it('the PHT date the request was filed (2026-08-10T17:00Z is already 11 Aug in Manila) on that sound-off\'s row only; the row SET is unchanged', async () => {
    db = world(); adminDb = adminWith([waiting('c-1', 'e-1', '2026-08-10T17:00:00Z')])
    const rows = await exportOpenDutyRows({ window: '24' })
    expect(rows.find((r) => idOf(r) === 'e-1')!.fixRequested).toBe('2026-08-11')
    expect(rows.filter((r) => idOf(r) !== 'e-1').every((r) => r.fixRequested === '')).toBe(true)
    expect(rows.map(idOf).sort()).toEqual((await pageIds({ window: '24' })).sort())
  })
  it('no admin client, or a failed read → every row says unknown (never blank) and the file still resolves', async () => {
    db = world(); adminDb = null
    expect((await exportOpenDutyRows({ window: '24' })).every((r) => r.fixRequested === 'unknown')).toBe(true)
    db = world(); adminDb = adminWith([], [{ table: 'sa_soundoff_corrections' }])
    expect((await exportOpenDutyRows({ window: '24' })).every((r) => r.fixRequested === 'unknown')).toBe(true)
  })
})
