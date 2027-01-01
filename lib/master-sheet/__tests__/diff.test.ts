import { describe, expect, it } from 'vitest'
import type { IdofEntry } from '@/types/master-lists'
import { computeDifferences, type DetachmentCheckRow, type DiffInput } from '../diff'
import type { SheetRow } from '../types'

const MON = '2026-11-23' // a Monday: the 7 compared days are Mon..Sun in order
const SUN = '2026-11-22'
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const

const grid = (v: number | null = 2) => ({ ds: Array<number | null>(7).fill(v), ns: Array<number | null>(7).fill(v) })

function row(over: Partial<SheetRow> & { rowId: string }): SheetRow {
  return {
    rowNumber: 5, status: 'operational', isLive: true, name: 'Sheet Site', batch: null, relieverRatio: null, dsCount: null, nsCount: null,
    dsIn: null, nsOut: null, supervisorDayOff: null, weekly: grid(2), reductions: null, errors: [],
    specs: { experienceYears: null, heightSg: null, heightLg: null, ladyGuardRequired: null, education: null, uniform: null, ppeExposed: null, ojtAllowance: null, additionalInterview: null, finalInterviewBy: null, ojtDays: null },
    ...over,
  }
}

function det(id: string, over: Partial<DetachmentCheckRow> = {}): DetachmentCheckRow {
  return {
    id, name: id.toUpperCase(), status: 'operational', client_id: null, batch_id: null, reliever_ratio: null, min_years_experience: null, height_req: null, lady_guard_required: false, lg_height_req: null,
    education_req: null, uniform_type: null, ppe_exposed: null, ojt_allowance: null, additional_req: null, final_interview_by: null, ojt_days: null,
    duty_ds_start: null, duty_ns_end: null, supervisor_day_off: null, ds_count: null, ns_count: null, start_date: null, ...over,
  }
}

// A permanent IDOF line with one count per weekday and shift (Monday-first arrays).
function idof(ds: number[], ns: number[], over: Partial<IdofEntry> = {}): IdofEntry {
  const counts = Object.fromEntries(DAYS.flatMap((d, i) => [[`${d}_ds_count`, ds[i]], [`${d}_ns_count`, ns[i]]]))
  return { id: `i-${Math.random()}`, post_type: 'permanent', request_type: 'increase', start_date: '2020-01-01', end_date: null, hours_per_day: 8, ...counts, ...over } as unknown as IdofEntry
}
const same = (n: number) => Array<number>(7).fill(n)

function run(over: Partial<DiffInput> & { rows: SheetRow[] }) {
  return computeDifferences({ links: [], dets: [], idofsByDetachment: new Map(), batches: [], todayPht: MON, clientReqs: new Map(), ...over })
}
const link = (sheet_row_id: string, detachment_id: string) => ({ sheet_row_id, detachment_id, skip_reason: null })
const heads = (d: ReturnType<typeof run>) => d.filter((x) => x.kind === 'headcount')

describe('computeDifferences: headcount', () => {
  it('Tue NS sheet 3 vs IDOF 2 is a headcount difference', () => {
    const r = row({ rowId: 'R1', weekly: { ds: same(2), ns: [2, 3, 2, 2, 2, 2, 2] } })
    const out = heads(run({ rows: [r], links: [link('R1', 'a')], dets: [det('a')], idofsByDetachment: new Map([['a', [idof(same(2), same(2))]]]) }))
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ sheetRowId: 'R1', detachmentId: null, field: 'Tue NS', sheetValue: '3', appValue: '2' })
  })

  it('an IDOF that matches the grid on all 14 cells gives none', () => {
    const r = row({ rowId: 'R1', weekly: { ds: [1, 2, 3, 4, 5, 6, 7], ns: [7, 6, 5, 4, 3, 2, 1] } })
    expect(heads(run({ rows: [r], links: [link('R1', 'a')], dets: [det('a')], idofsByDetachment: new Map([['a', [idof([1, 2, 3, 4, 5, 6, 7], [7, 6, 5, 4, 3, 2, 1])]]]) }))).toEqual([])
  })

  // D1 / D5: one sheet row, several sites, compared with their TOTAL.
  it('sites A 2 + B 1 against a sheet 3 is no difference; against 4 it is ONE difference that names both sites', () => {
    const dets = [det('a'), det('b')]
    const idofs = new Map([['a', [idof(same(2), same(0))]], ['b', [idof(same(1), same(0))]]])
    const links = [link('R1', 'a'), link('R1', 'b')]
    expect(heads(run({ rows: [row({ rowId: 'R1', weekly: { ds: same(3), ns: same(0) } })], links, dets, idofsByDetachment: idofs }))).toEqual([])
    const four = heads(run({ rows: [row({ rowId: 'R1', weekly: { ds: [4, 3, 3, 3, 3, 3, 3], ns: same(0) } })], links, dets, idofsByDetachment: idofs }))
    expect(four).toHaveLength(1)
    expect(four[0]).toMatchObject({ field: 'Mon DS', sheetValue: '4', appValue: '3 (A 2 + B 1)' })
    expect(four[0].contributors).toEqual([{ detachment_id: 'a', value: 2, stand_in: false }, { detachment_id: 'b', value: 1, stand_in: false }])
  })

  // Pooling (a sub counts with its main unless the sheet has its own row for it). The failure it guards: the sheet lists "Cyber Park" at 16 guards
  // (main 8 + its ADHOC sub 8) and the check raises a false 16-vs-8 difference every morning, or double-counts a sub the sheet lists separately.
  describe('a sub counts with its main unless the sheet has its own row for it', () => {
    const pooled = [det('main'), det('sub', { parent_detachment_id: 'main' })]
    const idofs = new Map([['main', [idof(same(8), same(0))]], ['sub', [idof(same(8), same(0))]]])
    const sheet = (rowId: string, n: number) => row({ rowId, weekly: { ds: same(n), ns: same(0) } })

    it('main 8 + an unlinked sub 8 against a sheet 16 matches; against 15 it is one difference listing both as contributors', () => {
      expect(heads(run({ rows: [sheet('R1', 16)], links: [link('R1', 'main')], dets: pooled, idofsByDetachment: idofs }))).toEqual([])
      const out = heads(run({ rows: [row({ rowId: 'R1', weekly: { ds: [15, 16, 16, 16, 16, 16, 16], ns: same(0) } })], links: [link('R1', 'main')], dets: pooled, idofsByDetachment: idofs }))
      expect(out).toHaveLength(1)
      expect(out[0]).toMatchObject({ field: 'Mon DS', sheetValue: '15', appValue: '16 (MAIN 8 + SUB 8)' })
      expect(out[0].contributors).toEqual([{ detachment_id: 'main', value: 8, stand_in: false }, { detachment_id: 'sub', value: 8, stand_in: false, sub_of: 'main' }])
    })

    it('a sub linked to its OWN sheet row is compared there only: the main row compares 8 (no double count) and the sub row matches', () => {
      const rows = [sheet('R1', 8), sheet('R2', 8)]
      expect(heads(run({ rows, links: [link('R1', 'main'), link('R2', 'sub')], dets: pooled, idofsByDetachment: idofs }))).toEqual([])
    })

    it('a "/" row linked to the main AND the sub counts the sub once', () => {
      expect(heads(run({ rows: [sheet('R1', 16)], links: [link('R1', 'main'), link('R1', 'sub')], dets: pooled, idofsByDetachment: idofs }))).toEqual([])
    })

    // Failure caught: a pooled sub's saved-count figure published without the "saved count" label, while the pairing screen labels the same total.
    it('a pooled sub that has no IDOF contributes its saved count and the published difference says so', () => {
      const dets = [det('main'), det('sub', { parent_detachment_id: 'main', ds_count: 8, ns_count: 0, start_date: '2020-01-01' })]
      const out = heads(run({ rows: [sheet('R1', 15)], links: [link('R1', 'main')], dets, idofsByDetachment: new Map([['main', [idof(same(8), same(0))]]]) }))
      expect(out[0].appValue).toBe('16 (MAIN 8 + SUB 8; saved count — no IDOF encoded)')
      expect(out[0].contributors?.map((c) => c.stand_in)).toEqual([false, true])
    })

    // Failure caught: a main whose end date has passed still absorbs its sub's guards and hides the sub's missing-from-sheet row (pools.ts: a sub whose main ended stands alone).
    it('a main that has ended does not pool its sub: the main compares 8 only and the sub is flagged missing', () => {
      const dets = [det('main', { end_date: '2026-11-22' }), det('sub', { parent_detachment_id: 'main' })]
      const out = run({ rows: [sheet('R1', 8)], links: [link('R1', 'main')], dets, idofsByDetachment: idofs })
      expect(heads(out)).toEqual([])
      expect(out.filter((d) => d.field === 'missing_from_sheet').map((d) => d.detachmentId)).toEqual(['sub'])
    })

    it('a terminated sub is ignored', () => {
      const dets = [det('main'), det('sub', { parent_detachment_id: 'main', status: 'terminated' })]
      expect(heads(run({ rows: [sheet('R1', 8)], links: [link('R1', 'main')], dets, idofsByDetachment: idofs }))).toEqual([])
    })

    it('an unlinked operational sub is not "missing from the sheet" when its main is linked; when the main is unlinked both are flagged', () => {
      const missing = (links: ReturnType<typeof link>[]) => run({ rows: [sheet('R1', 16)], links, dets: pooled, idofsByDetachment: idofs }).filter((d) => d.field === 'missing_from_sheet').map((d) => d.detachmentId)
      expect(missing([link('R1', 'main')])).toEqual([])
      expect(missing([])).toEqual(['main', 'sub'])
    })

    // Failure caught: a sub silently dropped from the missing list because its main is linked to a row the check never compares (terminated or duplicated Row ID).
    it('a sub is still missing from the sheet when its main is linked to a terminated row or a repeated Row ID', () => {
      const missing = (rows: SheetRow[]) => run({ rows, links: [link('R1', 'main')], dets: pooled, idofsByDetachment: idofs }).filter((d) => d.field === 'missing_from_sheet').map((d) => d.detachmentId)
      expect(missing([row({ rowId: 'R1', isLive: false, status: 'terminated' })])).toEqual(['sub'])
      expect(missing([sheet('R1', 16), row({ rowId: 'R1', rowNumber: 6, weekly: grid(9) })])).toEqual(['sub'])
      expect(missing([sheet('R1', 16)])).toEqual([])
    })
  })

  it('a site with saved counts and no IDOF matches its saved count; a different sheet value is labelled "saved count — no IDOF encoded"', () => {
    const d = det('a', { ds_count: 2, ns_count: 0 })
    const r = (n: number) => row({ rowId: 'R1', weekly: { ds: same(n), ns: same(0) } })
    expect(heads(run({ rows: [r(2)], links: [link('R1', 'a')], dets: [d] }))).toEqual([])
    const out = heads(run({ rows: [r(3)], links: [link('R1', 'a')], dets: [d] }))
    expect(out).toHaveLength(7)
    expect(out[0].appValue).toBe('2 (saved count — no IDOF encoded)')
    expect(out[0].contributors).toEqual([{ detachment_id: 'a', value: 2, stand_in: true }])
  })

  it('a skipped or unlinked row has no headcount difference (it is not a zero-staffed site)', () => {
    const rows = [row({ rowId: 'R1' }), row({ rowId: 'R2' })]
    expect(heads(run({ rows, links: [{ sheet_row_id: 'R1', detachment_id: null, skip_reason: 'no site' }] }))).toEqual([])
  })

  it('a terminated linked site is left out of the total (marked excluded) and keeps its status difference', () => {
    const idofs = new Map([['a', [idof(same(2), same(0))]], ['t', [idof(same(5), same(0))]]])
    const out = run({ rows: [row({ rowId: 'R1', weekly: { ds: same(3), ns: same(0) } })], links: [link('R1', 'a'), link('R1', 't')], dets: [det('a'), det('t', { status: 'terminated' })], idofsByDetachment: idofs })
    expect(heads(out)[0].contributors).toContainEqual({ detachment_id: 't', value: null, stand_in: false, excluded: true })
    expect(heads(out)[0].appValue).toBe('2')
    expect(out).toContainEqual(expect.objectContaining({ kind: 'status', field: 'app_terminated', detachmentId: 't' }))
  })

  it('a temporary line is not part of the permanent headcount', () => {
    const idofs = new Map([['a', [idof(same(2), same(0)), idof(same(3), same(0), { post_type: 'temporary' })]]])
    expect(heads(run({ rows: [row({ rowId: 'R1', weekly: { ds: same(2), ns: same(0) } })], links: [link('R1', 'a')], dets: [det('a')], idofsByDetachment: idofs }))).toEqual([])
  })

  // The sheet is Monday-first and the app's day-of-week is Sunday-first: a Sunday check must read the sheet's LAST column for today.
  it('on a Sunday the first compared day is the sheet\'s Sunday column', () => {
    const weekly = { ds: [1, 1, 1, 1, 1, 1, 5], ns: same(0) }
    const idofs = new Map([['a', [idof([1, 1, 1, 1, 1, 1, 5], same(0))]]])
    expect(heads(run({ rows: [row({ rowId: 'R1', weekly })], links: [link('R1', 'a')], dets: [det('a')], idofsByDetachment: idofs, todayPht: SUN }))).toEqual([])
    const bad = heads(run({ rows: [row({ rowId: 'R1', weekly: { ds: [1, 1, 1, 1, 1, 1, 4], ns: same(0) } })], links: [link('R1', 'a')], dets: [det('a')], idofsByDetachment: idofs, todayPht: SUN }))
    expect(bad.map((d) => d.field)).toEqual(['Sun DS'])
  })

  it('an empty grid cell is not compared (never read as zero)', () => {
    const weekly = { ds: [null, 2, 2, 2, 2, 2, 2], ns: same(2) }
    expect(heads(run({ rows: [row({ rowId: 'R1', weekly })], links: [link('R1', 'a')], dets: [det('a')], idofsByDetachment: new Map([['a', [idof([9, 2, 2, 2, 2, 2, 2], same(2))]]]) }))).toEqual([])
  })
})

describe('computeDifferences: sheet arithmetic, status, spec', () => {
  it('8 - 2 written as 8 in the grid gives one sheet_arithmetic difference', () => {
    const r = row({ rowId: 'R1', dsCount: 8, nsCount: 8, weekly: { ds: [6, 6, 6, 6, 6, 6, 8], ns: same(8) }, reductions: { ds: [2, 2, 2, 2, 2, 2, 2], ns: same(0) } })
    const out = run({ rows: [r] }).filter((d) => d.kind === 'sheet_arithmetic')
    expect(out).toEqual([expect.objectContaining({ sheetRowId: 'R1', detachmentId: null, field: 'Sun DS', sheetValue: '8 − 2 = 6, grid 8' })])
  })

  it('a single_post detachment with no link is NOT missing from the sheet; an operational one is; a terminated one is not', () => {
    const dets = [det('sp', { status: 'single_post' }), det('op'), det('t', { status: 'terminated' })]
    const missing = run({ rows: [], dets }).filter((d) => d.field === 'missing_from_sheet')
    expect(missing.map((d) => d.detachmentId)).toEqual(['op'])
  })

  it('a linked row that vanished from the sheet is reported once per sheet row, even with two sites', () => {
    const out = run({ rows: [], links: [link('R9', 'a'), link('R9', 'b')], dets: [det('a'), det('b')] }).filter((d) => d.field === 'row_gone')
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ sheetRowId: 'R9', detachmentId: null })
  })

  it('a Row ID held twice in the sheet produces no differences for either occurrence', () => {
    const rows = [row({ rowId: 'D', weekly: grid(9) }), row({ rowId: 'D', rowNumber: 6, weekly: grid(9) })]
    expect(run({ rows, links: [link('D', 'a')], dets: [det('a')] }).filter((d) => d.kind !== 'status')).toEqual([])
  })

  it('education in another order is not a spec difference', () => {
    const r = row({ rowId: 'R1', specs: { ...row({ rowId: 'x' }).specs, education: ['HS', '3rd Yr'] } })
    expect(run({ rows: [r], links: [link('R1', 'a')], dets: [det('a', { education_req: '3rd Yr, HS' })] }).filter((d) => d.kind === 'spec')).toEqual([])
  })

  it('shift time 06:00 from the sheet equals the app\'s 06:00:00, and 07:00 does not', () => {
    const d = det('a', { duty_ds_start: '06:00:00' })
    expect(run({ rows: [row({ rowId: 'R1', dsIn: '06:00' })], links: [link('R1', 'a')], dets: [d] }).filter((x) => x.field === 'duty_ds_start')).toEqual([])
    expect(run({ rows: [row({ rowId: 'R1', dsIn: '07:00' })], links: [link('R1', 'a')], dets: [d] }).filter((x) => x.field === 'duty_ds_start')).toEqual([expect.objectContaining({ sheetValue: '07:00', appValue: '06:00' })])
  })

  it('supervisor day off compares as a set: none = nothing saved, "Sat, Sun" = {sunday, saturday}', () => {
    const base = (cell: string, app: string[] | null) => run({ rows: [row({ rowId: 'R1', supervisorDayOff: cell })], links: [link('R1', 'a')], dets: [det('a', { supervisor_day_off: app })] }).filter((x) => x.field === 'supervisor_day_off')
    expect(base('none', null)).toEqual([])
    expect(base('Sat, Sun', ['sunday', 'saturday'])).toEqual([])
    expect(base('Sunday', ['saturday'])).toHaveLength(1)
    expect(base('Whenever', ['saturday'])).toEqual([])
    expect(base('Sat-Sun', ['saturday'])).toEqual([])
  })

  it('a sheet batch the app lacks keeps the site\'s current batch number on the app side (not a dash)', () => {
    const out = run({ rows: [row({ rowId: 'R1', batch: 99 })], links: [link('R1', 'a')], dets: [det('a', { batch_id: 'b4' })], batches: [{ id: 'b4', batch_number: 4, active: true }] })
    expect(out.filter((x) => x.field === 'batch_id')).toEqual([expect.objectContaining({ sheetValue: '99', appValue: '4' })])
  })

  it('a combined row\'s spec difference is reported for the site that differs, not the other', () => {
    const r = row({ rowId: 'R1', specs: { ...row({ rowId: 'x' }).specs, ojtDays: 5 } })
    const out = run({ rows: [r], links: [link('R1', 'a'), link('R1', 'b')], dets: [det('a', { ojt_days: 5 }), det('b', { ojt_days: 3 })] }).filter((d) => d.kind === 'spec')
    expect(out).toEqual([expect.objectContaining({ detachmentId: 'b', field: 'ojt_days', sheetValue: '5', appValue: '3' })])
  })
})
