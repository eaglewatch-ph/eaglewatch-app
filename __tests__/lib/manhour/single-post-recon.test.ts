// __tests__/lib/manhour/single-post-recon.test.ts
import { describe, it, expect } from 'vitest'
import { detectDiscrepancies, FLAG_LABELS, SEVERITY } from '@/lib/manhour/single-post-recon'
import type { DtrRow, SoundoffRow } from '@/lib/manhour/single-post-recon'

const baseDtr = (over: Partial<DtrRow> = {}): DtrRow => ({
  id: 'dtr1', guard_id: 'g1', guard_name: 'Juan', detachment_id: 'd1',
  detachment_name: 'Post A', client_name: 'ClientCo', work_date: '2026-02-03',
  status: 'present', shift: 'DS', time_in: '2026-02-03T00:00:00Z', time_out: '2026-02-03T12:00:00Z',
  hours_worked: 12, hours_rendered: 12, confirmed_at: '2026-02-04T00:00:00Z',
  manually_edited_by: null, edit_reason_code: null, flag_type: null, source: 'soundoff',
  ...over,
})
// A clean backing pair so unrelated detectors stay silent.
const cleanPair = (workDate = '2026-02-03'): SoundoffRow[] => ([
  { id: 's-in', guard_id: 'g1', guard_name: 'Juan', detachment_id: 'd1', type: 'start',
    shift: 'DS', hours_rendered: null, photo_url: 'p.jpg', latitude: 14.5, longitude: 121.0,
    submitted_at: `${workDate}T00:00:00Z`, submitted_by: 'g1', work_date: workDate },
  { id: 's-out', guard_id: 'g1', guard_name: 'Juan', detachment_id: 'd1', type: 'end',
    shift: 'DS', hours_rendered: 12, photo_url: 'p2.jpg', latitude: 14.5, longitude: 121.0,
    submitted_at: `${workDate}T12:00:00Z`, submitted_by: 'g1', work_date: workDate },
])
const TODAY = '2026-06-02'

describe('detectDiscrepancies — flag_type passthrough', () => {
  it('surfaces the integrity flag_types as-is', () => {
    for (const ft of ['mismatch', 'day_off_conflict', 'missing_start', 'missing_end', 'duplicate_soundoff']) {
      const d = detectDiscrepancies({ dtrRows: [baseDtr({ flag_type: ft })], soundoffRows: cleanPair(), todayIso: TODAY })
      expect(d.some((x) => x.flag === ft)).toBe(true)
    }
  })
  it('ignores extension / undertime / null flag_types', () => {
    for (const ft of ['extension', 'undertime', null]) {
      const d = detectDiscrepancies({ dtrRows: [baseDtr({ flag_type: ft })], soundoffRows: cleanPair(), todayIso: TODAY })
      expect(d.some((x) => x.flag === 'mismatch' || x.flag === 'missing_end')).toBe(false)
    }
  })
  it('attaches the cell backing sound-off id to a passthrough flag (so it deep-links)', () => {
    const d = detectDiscrepancies({ dtrRows: [baseDtr({ flag_type: 'mismatch' })], soundoffRows: cleanPair(), todayIso: TODAY })
    expect(d.find((x) => x.flag === 'mismatch')?.soundoffId).toBe('s-in')
  })
  it('passthrough flag carries the backing soundoff GPS evidence', () => {
    const pair = cleanPair()
    pair[0].latitude = 14.5895
    pair[0].longitude = 120.9842
    pair[0].photo_url = 'https://example.com/photo.jpg'
    const d = detectDiscrepancies({ dtrRows: [baseDtr({ flag_type: 'mismatch' })], soundoffRows: pair, todayIso: TODAY })
    const flag = d.find((x) => x.flag === 'mismatch')
    expect(flag?.latitude).toBe(14.5895)
    expect(flag?.longitude).toBe(120.9842)
    expect(flag?.photoPath).toBe('https://example.com/photo.jpg')
  })
  it('unbacked_dtr carries no soundoffId (genuinely no sound-off on file)', () => {
    const d = detectDiscrepancies({ dtrRows: [baseDtr({ source: 'manual' })], soundoffRows: [], todayIso: TODAY })
    expect(d.find((x) => x.flag === 'unbacked_dtr')?.soundoffId).toBeNull()
  })
  it('unbacked_dtr carries null GPS evidence (no sound-off to read from)', () => {
    const d = detectDiscrepancies({ dtrRows: [baseDtr({ source: 'manual' })], soundoffRows: [], todayIso: TODAY })
    const flag = d.find((x) => x.flag === 'unbacked_dtr')
    expect(flag?.latitude).toBeNull()
    expect(flag?.longitude).toBeNull()
    expect(flag?.photoPath).toBeNull()
  })
})

describe('detectDiscrepancies — manual_no_reason', () => {
  it('flags a hand-edited cell with no reason', () => {
    const d = detectDiscrepancies({ dtrRows: [baseDtr({ manually_edited_by: 'admin1', edit_reason_code: null })], soundoffRows: cleanPair(), todayIso: TODAY })
    expect(d.some((x) => x.flag === 'manual_no_reason')).toBe(true)
  })
  it('does not flag when a reason is present', () => {
    const d = detectDiscrepancies({ dtrRows: [baseDtr({ manually_edited_by: 'admin1', edit_reason_code: 'incorrect_soundoff_data' })], soundoffRows: cleanPair(), todayIso: TODAY })
    expect(d.some((x) => x.flag === 'manual_no_reason')).toBe(false)
  })
})

describe('detectDiscrepancies — unconfirmed_billed', () => {
  it('flags billed+unconfirmed in an elapsed period', () => {
    const d = detectDiscrepancies({ dtrRows: [baseDtr({ confirmed_at: null })], soundoffRows: cleanPair(), todayIso: TODAY })
    expect(d.some((x) => x.flag === 'unconfirmed_billed')).toBe(true)
  })
  it('does not flag in the current (not-yet-elapsed) period', () => {
    const d = detectDiscrepancies({ dtrRows: [baseDtr({ work_date: '2026-06-02', confirmed_at: null })], soundoffRows: cleanPair('2026-06-02'), todayIso: '2026-06-02' })
    expect(d.some((x) => x.flag === 'unconfirmed_billed')).toBe(false)
  })
})

describe('labels + severity maps', () => {
  it('every flag has a label and a severity', () => {
    for (const f of Object.keys(FLAG_LABELS)) expect(SEVERITY[f as keyof typeof SEVERITY]).toBeTruthy()
  })
})

// Task 3 tests
import type { SoundoffRow as SO } from '@/lib/manhour/single-post-recon'

describe('detectDiscrepancies — unbacked_dtr', () => {
  it('flags a billed cell with no backing start/end session', () => {
    const d = detectDiscrepancies({ dtrRows: [baseDtr({ source: 'manual' })], soundoffRows: [], todayIso: TODAY })
    expect(d.some((x) => x.flag === 'unbacked_dtr')).toBe(true)
  })
  it('does not flag when a backing pair exists', () => {
    const d = detectDiscrepancies({ dtrRows: [baseDtr()], soundoffRows: cleanPair(), todayIso: TODAY })
    expect(d.some((x) => x.flag === 'unbacked_dtr')).toBe(false)
  })
})

describe('detectDiscrepancies — tamper_risk', () => {
  it('flags a backing sound-off with no GPS (high) once per cell', () => {
    const so: SO[] = [
      { ...cleanPair()[0], latitude: null, longitude: null }, cleanPair()[1],
    ]
    const d = detectDiscrepancies({ dtrRows: [baseDtr()], soundoffRows: so, todayIso: TODAY })
    const t = d.filter((x) => x.flag === 'tamper_risk')
    expect(t).toHaveLength(1)
    expect(t[0].severity).toBe('high')
    expect(t[0].soundoffId).toBe('s-in')
  })
  it('stays silent for a clean photo+GPS pair', () => {
    const d = detectDiscrepancies({ dtrRows: [baseDtr()], soundoffRows: cleanPair(), todayIso: TODAY })
    expect(d.some((x) => x.flag === 'tamper_risk')).toBe(false)
  })
})

describe('detectDiscrepancies — shift_mismatch', () => {
  it('flags start.shift != end.shift', () => {
    const so: SO[] = [cleanPair()[0], { ...cleanPair()[1], shift: 'NS' }]
    const d = detectDiscrepancies({ dtrRows: [baseDtr()], soundoffRows: so, todayIso: TODAY })
    expect(d.some((x) => x.flag === 'shift_mismatch')).toBe(true)
  })
  it('treats a null shift as unknown (no mismatch)', () => {
    const so: SO[] = [cleanPair()[0], { ...cleanPair()[1], shift: null }]
    const d = detectDiscrepancies({ dtrRows: [baseDtr()], soundoffRows: so, todayIso: TODAY })
    expect(d.some((x) => x.flag === 'shift_mismatch')).toBe(false)
  })
})

// Task 4 tests
import { aggregateOverview } from '@/lib/manhour/single-post-recon'
import type { Discrepancy } from '@/lib/manhour/single-post-recon'

describe('aggregateOverview', () => {
  const mk = (det: string, flag: string): Discrepancy => ({
    detachment_id: det, detachment_name: `Post ${det}`, client_name: 'C',
    guard_id: 'g', guard_name: 'G', work_date: '2026-02-03', shift: 'DS',
    flag: flag as Discrepancy['flag'], severity: 'high', detail: '', soundoffId: null,
    photoPath: null, latitude: null, longitude: null,
  })
  it('rolls up totals + per-flag counts per detachment, sorted by total desc', () => {
    const rows = aggregateOverview([mk('d1', 'mismatch'), mk('d1', 'mismatch'), mk('d1', 'unbacked_dtr'), mk('d2', 'tamper_risk')])
    expect(rows[0].detachment_id).toBe('d1')
    expect(rows[0].total).toBe(3)
    expect(rows[0].byFlag.mismatch).toBe(2)
    expect(rows[0].byFlag.unbacked_dtr).toBe(1)
    expect(rows[1].detachment_id).toBe('d2')
    expect(rows[1].total).toBe(1)
  })
  it('returns [] for no discrepancies', () => {
    expect(aggregateOverview([])).toEqual([])
  })
})
