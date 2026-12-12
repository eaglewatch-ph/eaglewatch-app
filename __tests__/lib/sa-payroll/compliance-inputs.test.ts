// REAL loaders against the in-memory double (Task 5S)
import { describe, it, expect, vi } from 'vitest'
import { memorySupabase, FIRST_SOUNDOFF_FAILS, type InjectedFailure } from './helpers/memory-supabase'
import { loadComplianceInputs, loadTwinIdsByWindow } from '@/lib/sa-payroll/compliance-inputs'

vi.spyOn(console, 'error').mockImplementation(() => {})
const sa = (id: string) => ({ position: 'Security Assistant', employees: { id, full_name: id, user_id: null, employee_type: 'sa', status: 'on_duty' } })
const per = (id: string, code: string, s: string, e: string, batch: number) => ({ id, period_code: code, start_date: s, end_date: e, dmc_submission_date: '2026-06-05', payroll_batches: { batch_number: batch } })
const tables = () => ({
  detachment_supervisors: [sa('sa-1')],
  payroll_periods: [
    per('p-may1', '0526', '2026-05-01', '2026-05-15', 2), per('p-may1-b1', '0526', '2026-05-01', '2026-05-15', 1),
    per('p-may2', '1526', '2026-05-16', '2026-05-31', 2),
  ],
  v_sa_payroll_dmc_rows: [] as Record<string, unknown>[],
  sa_soundoffs: [{ id: 's0', sa_id: 'sa-1', submitted_at: '2026-04-02T00:00:00Z', deleted_at: null }],
})
const run = (over: Record<string, Record<string, unknown>[]> = {}, fail: InjectedFailure[] = []) =>
  loadComplianceInputs(memorySupabase({ ...tables(), ...over }, { fail }).client, { windowSize: 6, today: '2026-05-20', includeCurrent: true })

describe('loadComplianceInputs', () => {
  it('displayed periods are ELAPSED only; the current period rides separately', async () => {
    const r = await run()
    if (!r.ok) throw new Error('expected ok')
    expect(r.inputs.periods.map((p) => p.period_code)).toEqual(['0526'])
    expect(r.inputs.currentPeriod?.period_code).toBe('1526')
    expect(r.inputs.cells.some((c) => c.period.period_code === '1526')).toBe(true)
  })

  it('twin payroll_periods rows sharing a window yield ONE cell per SA (candidates must be one-per-window, or buildBacklog double-counts)', async () => {
    const r = await run()
    if (!r.ok) throw new Error('expected ok')
    const may1 = r.inputs.cells.filter((c) => c.saId === 'sa-1' && c.period.start_date === '2026-05-01' && c.period.end_date === '2026-05-15')
    expect(may1).toHaveLength(1)
    expect(may1[0].period.id).toBe('p-may1')   // the batch-2 twin represents the window
    expect(r.inputs.allPeriods.filter((p) => p.start_date === '2026-05-01')).toHaveLength(1)
    expect(r.inputs.cells).toHaveLength(2)   // sa-1 x (0526 elapsed + 1526 current)
  })

  it('raw twin rows handed in via allPeriods are still de-duplicated to ONE cell per window', async () => {
    const raw = [
      { id: 'p-may1-b1', period_code: '0526', start_date: '2026-05-01', end_date: '2026-05-15', batch_number: 1 },
      { id: 'p-may1', period_code: '0526', start_date: '2026-05-01', end_date: '2026-05-15', batch_number: 2 },
      { id: 'p-may2', period_code: '1526', start_date: '2026-05-16', end_date: '2026-05-31', batch_number: 2 },
    ]
    const r = await loadComplianceInputs(memorySupabase(tables()).client, { windowSize: 6, today: '2026-05-20', includeCurrent: true, allPeriods: raw })
    if (!r.ok) throw new Error('expected ok')
    expect(r.inputs.allPeriods.map((p) => p.id)).toEqual(['p-may2', 'p-may1'])
    expect(r.inputs.cells.filter((c) => c.period.start_date === '2026-05-01')).toHaveLength(1)
  })

  it('GENUINELY empty is reported as such (reads succeeded), distinct from a failed read', async () => {
    expect(await run({ detachment_supervisors: [] })).toEqual({ ok: false, reason: 'no_roster' })
    expect(await run({ payroll_periods: [] })).toEqual({ ok: false, reason: 'no_periods' })
  })

  it('CURRENT-ONLY scope is a valid window: nothing finished yet, includeCurrent:true → ok with the current period; includeCurrent:false → no_periods', async () => {
    const only = { payroll_periods: [per('p-may2', '1526', '2026-05-16', '2026-05-31', 2), per('p-jun1', '0626', '2026-06-01', '2026-06-15', 2)] }   // today 2026-05-20: current + a future one
    const withCurrent = await run(only)
    if (!withCurrent.ok) throw new Error('expected ok')
    expect(withCurrent.inputs.periods).toEqual([])
    expect(withCurrent.inputs.currentPeriod?.period_code).toBe('1526')
    expect(withCurrent.inputs.cells.some((c) => c.period.period_code === '1526')).toBe(true)
    expect(await loadComplianceInputs(memorySupabase({ ...tables(), ...only }).client, { windowSize: 6, today: '2026-05-20', includeCurrent: false })).toEqual({ ok: false, reason: 'no_periods' })
  })

  // Each row: a read that fails with { data: null, error } must surface as 'unavailable' naming that read —
  // never as an empty roster / "no period finished" / owed pre-data cells.
  it.each<[string, InjectedFailure, string]>([
    ['roster', { table: 'detachment_supervisors' }, 'roster'],
    ['periods list', { table: 'payroll_periods', when: ({ filters }) => filters.length === 0 }, 'periods'],
    ['deadlines', { table: 'payroll_periods', when: ({ filters }) => filters.some(([op, a]) => op === 'in' && a[0] === 'id') }, 'deadlines'],
    ['DMC rows', { table: 'v_sa_payroll_dmc_rows' }, 'dmc_rows'],
    ['first sound-off (recently joined SA)', FIRST_SOUNDOFF_FAILS, 'first_soundoff'],
  ])('a failed %s read → { reason: "unavailable" } naming it', async (_n, failure, label) => {
    const r = await run({}, [failure])
    expect(r).toMatchObject({ ok: false, reason: 'unavailable' })
    if (r.ok === false && r.reason === 'unavailable') expect(r.failed).toContain(label)
  })

  it('every failed read is named, not just the first', async () => {
    const r = await run({}, [{ table: 'v_sa_payroll_dmc_rows' }, FIRST_SOUNDOFF_FAILS])
    expect(r).toMatchObject({ ok: false, reason: 'unavailable' })
    if (r.ok === false && r.reason === 'unavailable') expect([...r.failed].sort()).toEqual(['dmc_rows', 'first_soundoff'])
  })

  it('the first-sound-off failure does NOT degrade to "no pre-data exemption" (the bug being fixed)', async () => {
    // sa-1 first filed on 2026-04-02: a period ending 2026-03-31 is pre-data. With the old swallowed error it
    // would have been computed as owed and then stamped authoritative by a successful scan.
    const r = await run({ payroll_periods: [per('p-mar2', '1526', '2026-03-16', '2026-03-31', 2), ...tables().payroll_periods] }, [FIRST_SOUNDOFF_FAILS])
    expect(r.ok).toBe(false)
  })

  it('a healthy first sound-off marks a period that ended before it as pre-data', async () => {
    const r = await run({ payroll_periods: [per('p-mar2', '1526', '2026-03-16', '2026-03-31', 2), ...tables().payroll_periods] })
    if (!r.ok) throw new Error('expected ok')
    expect(r.inputs.cells.find((c) => c.period.id === 'p-mar2')?.preData).toBe(true)
  })

  it('the page/tab inputs make NO twin-id read (only the Compliance CSV needs it)', async () => {
    const db = memorySupabase(tables())
    await loadComplianceInputs(db.client, { windowSize: 6, today: '2026-05-20', includeCurrent: true })
    expect(db.calls.some((c) => c.table === 'payroll_periods' && c.filters.some(([op, x]) => op === 'in' && x[0] === 'start_date'))).toBe(false)
  })

  it('DMC rows carry reviewed_at through to the inputs', async () => {
    const dmc = { id: 'd1', sa_id: 'sa-1', period_start: '2026-05-01', period_end: '2026-05-15', review_status: 'pending', submitted_at: null, reviewed_at: '2026-05-18T00:00:00Z' }
    const r = await run({ v_sa_payroll_dmc_rows: [dmc] })
    if (!r.ok) throw new Error('expected ok')
    expect(r.inputs.dmcRows).toEqual([dmc])
  })

  it('given allPeriods it does not re-read the periods list', async () => {
    const db = memorySupabase(tables())
    const first = await loadComplianceInputs(db.client, { windowSize: 6, today: '2026-05-20', includeCurrent: true })
    if (!first.ok) throw new Error('expected ok')
    const before = db.calls.filter((c) => c.table === 'payroll_periods' && c.filters.length === 0).length
    await loadComplianceInputs(db.client, { windowSize: 6, today: '2026-05-20', includeCurrent: true, allPeriods: first.inputs.allPeriods })
    expect(db.calls.filter((c) => c.table === 'payroll_periods' && c.filters.length === 0).length).toBe(before)
  })
})

describe('loadTwinIdsByWindow', () => {
  it('collects every payroll_periods.id per window, both batches', async () => {
    const m = await loadTwinIdsByWindow(memorySupabase(tables()).client, ['2026-05-01', '2026-05-16'])
    expect(m?.get('2026-05-01|2026-05-15')?.sort()).toEqual(['p-may1', 'p-may1-b1'])
    expect(m?.get('2026-05-16|2026-05-31')).toEqual(['p-may2'])
  })
  it('a failed read is null (reminders unknown), never an empty map', async () => {
    const fail: InjectedFailure = { table: 'payroll_periods', when: ({ filters }) => filters.some(([op, a]) => op === 'in' && a[0] === 'start_date') }
    expect(await loadTwinIdsByWindow(memorySupabase(tables(), { fail: [fail] }).client, ['2026-05-01'])).toBeNull()
  })
})
