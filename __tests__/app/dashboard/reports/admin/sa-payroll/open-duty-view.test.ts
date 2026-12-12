// INTEGRATION: the real scoped input loader, the real scan, the real builder.
import { describe, it, expect, vi } from 'vitest'
import { memorySupabase, FIRST_SOUNDOFF_FAILS, type InjectedFailure } from '@/__tests__/lib/sa-payroll/helpers/memory-supabase'
import { TODAY, uuid, twinRows } from '@/__tests__/lib/sa-payroll/helpers/sa-windows'
import { loadOpenDutyView } from '@/app/dashboard/reports/admin/sa-payroll/open-duties/open-duty-view'
import { parseOpenDutyFilter } from '@/lib/sa-payroll/open-duty-filter'

vi.spyOn(console, 'error').mockImplementation(() => {})
const NOW = Date.parse('2026-08-20T04:00:00Z')
// sa-1 filed a paired Start/End on 2026-01-05 (so older windows are pre-data) and has ONE orphan End on 2026-02-10,
// which sits inside the 13th finished period (k=13: 2026-02-01 .. 2026-02-15).
const world = (fail: InjectedFailure[] = []) => memorySupabase({
  detachment_supervisors: [{ position: 'Security Assistant', employees: { id: 'sa-1', full_name: 'Ana', user_id: null, employee_type: 'sa', status: 'on_duty' } }],
  payroll_periods: twinRows(30),
  v_sa_payroll_dmc_rows: [],
  sa_soundoffs: [
    { id: 's-a', sa_id: 'sa-1', submitted_at: '2026-01-05T00:00:00Z', type: 'start', status: 'on_duty', shift: 'DS', deleted_at: null },
    { id: 's-b', sa_id: 'sa-1', submitted_at: '2026-01-05T08:00:00Z', type: 'end', status: 'on_duty', shift: 'DS', deleted_at: null },
    { id: 'e-orphan', sa_id: 'sa-1', submitted_at: '2026-02-10T02:00:00Z', type: 'end', status: 'on_duty', shift: 'DS', deleted_at: null },
  ],
}, { fail }).client
const view = (params: Record<string, string>, fail: InjectedFailure[] = []) =>
  loadOpenDutyView(world(fail), { filter: parseOpenDutyFilter(params), today: TODAY, nowMs: NOW })

describe('loadOpenDutyView — requested period (finding 2)', () => {
  it('the NONCANONICAL twin id of the 13th finished period, default window 12: widens to 24 and returns exactly that period\'s duty', async () => {
    const v = await view({ sa: 'sa-1', period: uuid(113) })
    if (v.status !== 'ok') throw new Error(`expected ok, got ${v.status}`)
    expect(v.effectiveWindow).toBe(24)
    expect(v.notice).toBeNull()
    expect(v.canonicalPeriodId).toBe(uuid(13))
    expect(v.rows.map((r) => r.soundoffId)).toEqual(['e-orphan'])
  })
  it('the canonical id gives the same answer', async () => {
    const v = await view({ period: uuid(13) })
    expect(v.status === 'ok' && v.rows.map((r) => r.soundoffId)).toEqual(['e-orphan'])
  })
  it('an UNKNOWN period id is not silently ignored: notice + the filter is dropped (rows for every period)', async () => {
    const v = await view({ period: uuid(777), window: '24' })   // window 24 so the Feb duty (13th finished period) is inside the scan
    if (v.status !== 'ok') throw new Error('expected ok')
    expect(v.notice).toBe('unknown_period')
    expect(v.canonicalPeriodId).toBeNull()
    expect(v.rows.map((r) => r.soundoffId)).toEqual(['e-orphan'])
  })
  it('a period older than the 24 most recent finished periods: nothing is scanned and the view says so', async () => {
    expect(await view({ period: uuid(126) })).toEqual({ status: 'period_not_scanned', notice: 'period_too_old' })   // k=26 is the 26th finished period
  })
  it('a failed id lookup is inputs_unavailable, not "unknown"', async () => {
    const v = await view({ period: uuid(113) }, [{ table: 'payroll_periods', when: ({ filters }) => filters.some(([op, a]) => op === 'eq' && a[0] === 'id') }])
    expect(v.status).toBe('inputs_unavailable')
  })
})

describe('loadOpenDutyView — a current-only scope is scanned (Codex round 2, finding 2)', () => {
  it('only the current + a future period exist, with an orphan End in the current one → the row is returned (not no_periods, not empty)', async () => {
    const db = memorySupabase({
      detachment_supervisors: [{ position: 'Security Assistant', employees: { id: 'sa-1', full_name: 'Ana', user_id: null, employee_type: 'sa', status: 'on_duty' } }],
      payroll_periods: [
        { id: uuid(0), period_code: 'cur', start_date: '2026-08-16', end_date: '2026-08-31', dmc_submission_date: null, payroll_batches: { batch_number: 2 } },
        { id: uuid(50), period_code: 'fut', start_date: '2026-09-01', end_date: '2026-09-15', dmc_submission_date: null, payroll_batches: { batch_number: 2 } },
      ],
      v_sa_payroll_dmc_rows: [],
      sa_soundoffs: [{ id: 'e-now', sa_id: 'sa-1', submitted_at: '2026-08-18T02:00:00Z', type: 'end', status: 'on_duty', shift: 'DS', deleted_at: null }],
    })
    const v = await loadOpenDutyView(db.client, { filter: parseOpenDutyFilter({}), today: TODAY, nowMs: NOW })
    if (v.status !== 'ok') throw new Error(`expected ok, got ${v.status}`)
    expect(v.rows.map((r) => r.soundoffId)).toEqual(['e-now'])
    // a blocking cell in the CURRENT period is not chased by any reminder
    expect(v.rows[0]).toMatchObject({ reminderCovered: false, reminderGap: 'current_period', saName: 'Ana' })
    expect(v.remindableSaIds).toEqual([])
  })
})

describe('loadOpenDutyView — failed reads are unavailable, never empty (finding 4)', () => {
  it('the first-sound-off read failing (recently joined SA) is inputs_unavailable — NOT old cells shown as owed', async () => {
    const v = await view({ window: '24' }, [FIRST_SOUNDOFF_FAILS])
    expect(v).toMatchObject({ status: 'inputs_unavailable' })
  })
  it('a failed scan keeps the inputs but reports backlog.available=false and no rows', async () => {
    const v = await view({ window: '24' }, [{ table: 'sa_soundoffs', when: ({ filters }) => filters.some(([op]) => op === 'gte') }])
    if (v.status !== 'ok') throw new Error('expected ok')
    expect(v.backlog.available).toBe(false)
    expect(v.rows).toEqual([])
  })
})

// Reminder reach through the real loader: a reminder chases the 12 most recent FINISHED periods, nothing else.
describe('loadOpenDutyView — reminder coverage per row (P9)', () => {
  // an orphan End inside the k-th period (k>=1), plus a first sound-off long before so no cell is pre-data
  const endInside = (k: number) => {
    const p = twinRows(30)[k * 2]
    return { id: `e-${k}`, sa_id: 'sa-1', submitted_at: `${p.start_date}T02:00:00Z`, type: 'end', status: 'on_duty', shift: 'DS', deleted_at: null }
  }
  const run = async (ks: number[], more: number[] = [], params: Record<string, string> = { window: '24' }) => {
    const db = memorySupabase({
      detachment_supervisors: [{ position: 'Security Assistant', employees: { id: 'sa-1', full_name: 'Ana', user_id: null, employee_type: 'sa', status: 'on_duty' } }],
      payroll_periods: twinRows(30),
      v_sa_payroll_dmc_rows: [],
      sa_soundoffs: [
        { id: 's-a', sa_id: 'sa-1', submitted_at: '2025-06-01T00:00:00Z', type: 'start', status: 'on_duty', shift: 'DS', deleted_at: null },
        { id: 's-b', sa_id: 'sa-1', submitted_at: '2025-06-01T08:00:00Z', type: 'end', status: 'on_duty', shift: 'DS', deleted_at: null },
        ...[...ks, ...more].map(endInside),
      ],
    })
    const v = await loadOpenDutyView(db.client, { filter: parseOpenDutyFilter(params), today: TODAY, nowMs: NOW })
    if (v.status !== 'ok') throw new Error(`expected ok, got ${v.status}`)
    return v
  }
  const runFiltered = (ks: number[], period: string) => run(ks, [], { window: '24', period })
  it('remindable SAs are those with an ON-SCREEN covered row: a period filter that hides the covered row leaves nobody remindable', async () => {
    const v = await run([12, 13])
    expect(v.remindableSaIds).toEqual(['sa-1'])
    const f = await runFiltered([12, 13], uuid(113))        // only the 13th finished period (via its noncanonical twin id)
    expect(f.rows.map((r) => r.soundoffId)).toEqual(['e-13'])
    expect(f.remindableSaIds).toEqual([])
  })
  it('a current-only row of an SA who also owes a reachable period is NOT covered (the gate is per row)', async () => {
    const v = await run([3], [0])
    const by = Object.fromEntries(v.rows.map((r) => [r.soundoffId, r]))
    expect(by['e-3']).toMatchObject({ reminderCovered: true, reminderGap: null })
    expect(by['e-0']).toMatchObject({ reminderCovered: false, reminderGap: 'current_period' })
    expect(v.remindableSaIds).toEqual(['sa-1'])
  })
  it('a row only in the 13th finished period is "older_than_reach"; the 12th is covered', async () => {
    const v = await run([12, 13])
    const by = Object.fromEntries(v.rows.map((r) => [r.soundoffId, r]))
    expect(by['e-13']).toMatchObject({ reminderCovered: false, reminderGap: 'older_than_reach' })
    expect(by['e-12']).toMatchObject({ reminderCovered: true, reminderGap: null })
    expect(v.remindableSaIds).toEqual(['sa-1'])
  })
})
