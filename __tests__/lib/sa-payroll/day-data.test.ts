import { describe, it, expect, vi } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'
import { buildDayVisits, loadDayVisits, type DayRows } from '@/lib/sa-payroll/day-data'

const ok = (data: unknown[]) => ({ data, error: null })
const empty: DayRows = { sp: [], spPs: [], det: [], detPs: [], other: [], incidents: [], soundoffs: [] }

const SP = {
  id: 'sp-1', submitted_at: '2026-05-04T02:30:00+00:00', guard_name: 'Juan Dela Cruz', travel_time_mins: 15, time_spent_mins: 90,
  travel_path_signed: true, health_declaration_done: false, opening_closing_checklist_done: true, lfo_compliant: true,
  tickler_policy_compliant: true, break_receipts_compliant: false, bag_inspection_compliant: true,
  uniform_hygiene_deviations: [], uniform_appearance_rating: 4, logbook_rating: 5, cellphone_compliance_rating: 3, attendance_rating: null,
  rm_mic_concerns: 'Late opening', sa_recommendation: 'Retrain', store_id: 'det-1', detachments: { name: 'McDo X' },
}

describe('buildDayVisits (pure)', () => {
  it('maps a McDo SP inspection: arrival derived like the ledger (submitted - time spent), checks, ratings, findings', () => {
    const v = buildDayVisits({ ...empty, sp: [SP] }, '2026-05-01', '2026-05-15').get('2026-05-04')![0]
    expect(v).toMatchObject({
      source: 'sp_mcdo', id: 'sp-1', workDate: '2026-05-04', storeId: 'det-1', storeName: 'McDo X', guardName: 'Juan Dela Cruz',
      arrivedAt: '2026-05-04T01:00:00.000Z', departedAt: '2026-05-04T02:30:00+00:00', travelMins: 15, spentMins: 90,
      findings: 'Late opening\nRetrain',
    })
    expect(v.checks).toMatchObject({ travelPathSigned: true, healthDeclaration: false, noUniformDeviations: true, breakReceipts: false })
    expect(v.ratings).toMatchObject({ uniformAppearance: 4, logbook: 5, cellphone: 3, attendance: null })
  })
  it('two visits to DIFFERENT detachments with the SAME name keep distinct storeIds (names are display only)', () => {
    const v = buildDayVisits({ ...empty, sp: [SP, { ...SP, id: 'sp-twin', store_id: 'det-9', submitted_at: '2026-05-04T05:30:00+00:00' }] }, '2026-05-01', '2026-05-15').get('2026-05-04')!
    expect(v.map((x) => x.storeName)).toEqual(['McDo X', 'McDo X'])
    expect(v.map((x) => x.storeId).sort()).toEqual(['det-1', 'det-9'])
  })
  it('a row with no detachment has storeId null (never undefined, so the hash is stable)', () => {
    const v = buildDayVisits({ ...empty, sp: [{ ...SP, store_id: null, detachments: null }] }, '2026-05-01', '2026-05-15').get('2026-05-04')![0]
    expect(v.storeId).toBeNull()
    expect(v.storeName).toBeNull()
  })
  it('a Planet Sports SP row is tagged sp_ps', () => {
    expect(buildDayVisits({ ...empty, spPs: [SP] }, '2026-05-01', '2026-05-15').get('2026-05-04')![0].source).toBe('sp_ps')
  })
  it('an SP row with no time spent keeps the ledger day (60-minute default) but shows no arrival', () => {
    const v = buildDayVisits({ ...empty, sp: [{ ...SP, id: 'sp-2', time_spent_mins: null, submitted_at: '2026-05-04T16:10:00+00:00' }] }, '2026-05-01', '2026-05-15')
    // 16:10Z = 00:10 PHT on the 5th; start = 23:10 PHT on the 4th -> the 4th
    expect(v.get('2026-05-04')![0]).toMatchObject({ id: 'sp-2', arrivedAt: null, spentMins: null })
    expect(v.has('2026-05-05')).toBe(false)
  })
  it('a visit starting 23:50 PHT and ending after midnight belongs to the START day', () => {
    const v = buildDayVisits({ ...empty, sp: [{ ...SP, id: 'sp-3', time_spent_mins: 30, submitted_at: '2026-05-04T16:20:00+00:00' }] }, '2026-05-01', '2026-05-15')
    expect(v.get('2026-05-04')?.[0].id).toBe('sp-3')
  })
  it('maps DET, other activity, incident and sound-off rows; days outside the period are dropped; each day is time-ordered', () => {
    const rows: DayRows = {
      ...empty,
      det: [{ id: 'd-1', visit_date: '2026-05-04', end_date: '2026-05-04', time_in: '11:00:00', time_out: '11:20:00', travel_time_mins: 10, time_spent_mins: 999, cellphone_policy_ok: true, uniform_haircut_ok: false,
        logbook_recording_ok: true, guard_appraisal_done: true, remarks: 'Fine', security_hazards_notes: null, detachment_id: 'det-a', detachments: { name: 'Det A' } }],
      other: [{ id: 'o-1', activity_date: '2026-05-04', end_date: null, time_in: '09:00:00', time_out: '10:30:00', category: 'cctv_review', findings: 'Checked 3 cams', detachment_id: null, detachments: null }],
      incidents: [{ id: 'i-1', incident_date: '2026-05-04T05:00:00+00:00', time_spent_mins: 45, risk_category: 'red', detachment_id: 'det-b', detachments: { name: 'Det B' } }],
      soundoffs: [
        { id: 's-2', submitted_at: '2026-05-04T10:00:00+00:00', type: 'end', status: 'on_duty', shift: 'DS' },
        { id: 's-1', submitted_at: '2026-05-04T00:00:00+00:00', type: 'start', status: 'on_duty', shift: 'DS' },
        { id: 's-0', submitted_at: '2026-04-30T16:00:00+00:00', type: 'start', status: 'on_duty', shift: 'NS' },     // 30 Apr 16:00Z = 1 May 00:00 PHT (first minute of the period)
        { id: 's-x', submitted_at: '2026-05-15T16:30:00+00:00', type: 'start', status: 'on_duty', shift: 'DS' },    // 16 May 00:30 PHT (next period, dropped)
      ],
    }
    const byDay = buildDayVisits(rows, '2026-05-01', '2026-05-15')
    expect([...byDay.keys()].sort()).toEqual(['2026-05-01', '2026-05-04'])
    const d4 = byDay.get('2026-05-04')!
    expect(d4.map((v) => v.id)).toEqual(['s-1', 'o-1', 'd-1', 'i-1', 's-2'])           // by arrival: 08:00, 09:00, 11:00, 13:00, 18:00 PHT
    expect(d4.find((v) => v.id === 'd-1')).toMatchObject({ source: 'det_mcdo', storeId: 'det-a', storeName: 'Det A', travelMins: 10, spentMins: 20, findings: 'Fine' })
    expect(d4.find((v) => v.id === 'd-1')!.checks).toMatchObject({ cellphonePolicy: true, uniformHaircut: false, logbookRecording: true })
    expect(d4.find((v) => v.id === 'o-1')).toMatchObject({ source: 'other_activity', label: 'cctv_review', spentMins: 90, arrivedAt: '2026-05-04T01:00:00.000Z', findings: 'Checked 3 cams' })
    expect(d4.find((v) => v.id === 'i-1')).toMatchObject({ source: 'incident', label: 'red', spentMins: 45, storeId: 'det-b', storeName: 'Det B', findings: null })
    expect(d4.find((v) => v.id === 's-1')).toMatchObject({ source: 'soundoff', storeId: null, label: 'start · on_duty · DS', arrivedAt: '2026-05-04T00:00:00+00:00', departedAt: null })
  })
  it('a blank or whitespace other-activity findings is null, like SP and det (stable hash)', () => {
    const row = { id: 'o-b', activity_date: '2026-05-04', end_date: null, time_in: '09:00:00', time_out: '10:00:00', category: 'cctv_review', detachment_id: null, detachments: null }
    for (const findings of ['', '   ', null]) {
      expect(buildDayVisits({ ...empty, other: [{ ...row, findings }] }, '2026-05-01', '2026-05-15').get('2026-05-04')![0].findings).toBeNull()
    }
  })
})

describe('loadDayVisits (strict)', () => {
  const tables = (over: Record<string, unknown> = {}) => fakeSupabase({
    tables: {
      sa_inspections_sp: { select: ok([SP]) }, sa_inspections_planet_sports_sp: { select: ok([]) },
      sa_inspections_det: { select: ok([]) }, sa_inspections_planet_sports_det: { select: ok([]) },
      sa_other_activities: { select: ok([]) }, sa_critical_incidents: { select: ok([]) }, sa_soundoffs: { select: ok([]) },
      ...over,
    } as never,
  })
  const args = { saId: 'sa-1', periodStart: '2026-05-01', periodEnd: '2026-05-15' }

  it('returns the visits by day when every source reads', async () => {
    const { client, calls } = tables()
    const r = await loadDayVisits(client as never, args)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.byDay.get('2026-05-04')?.[0].id).toBe('sp-1')
    // every query is scoped to this SA, soft-deleted rows excluded where the table has deleted_at (not other_activities)
    for (const c of calls.filter((x) => x.table !== 'sa_other_activities')) expect(c.filters).toContainEqual(['is', 'deleted_at', null])
    for (const c of calls) expect(c.filters).toContainEqual(['eq', 'sa_id', 'sa-1'])
  })
  it('a day where every source loads with zero rows is { ok: true } with no visits (distinct from a failed load)', async () => {
    const { client } = tables({ sa_inspections_sp: { select: ok([]) } })
    const r = await loadDayVisits(client as never, args)
    expect(r).toEqual({ ok: true, byDay: new Map() })
  })
  it.each([
    'sa_inspections_sp', 'sa_inspections_planet_sports_sp', 'sa_inspections_det', 'sa_inspections_planet_sports_det',
    'sa_other_activities', 'sa_critical_incidents', 'sa_soundoffs',
  ])('%s read error -> { ok: false } (never a partial day)', async (t) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { client } = tables({ [t]: { select: { data: null, error: { message: 'boom' } } } })
      expect(await loadDayVisits(client as never, args)).toEqual({ ok: false })
    } finally {
      spy.mockRestore()
    }
  })
})
