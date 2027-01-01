import { describe, expect, it } from 'vitest'
import type { SheetRow } from '@/lib/master-sheet/types'
import { toRequirementValues } from './resolve'
import { buildUnitFacts, sameValue, sheetRowsByDetachment, type DetachmentRequirementRow } from './suggest'

const det = (id: string, own: Record<string, unknown> = {}): DetachmentRequirementRow => ({ id, name: `Site ${id}`, client_id: 'c1', ...toRequirementValues(own) })
const row = (rowId: string, specs: Partial<SheetRow['specs']>): SheetRow => ({
  rowNumber: 5, rowId, status: 'operational', isLive: true, name: 'Test Site', batch: null, relieverRatio: null, dsCount: null, nsCount: null,
  dsIn: null, nsOut: null, supervisorDayOff: null, weekly: { ds: [], ns: [] }, reductions: { ds: [], ns: [] }, errors: [],
  specs: { experienceYears: null, heightSg: null, heightLg: null, ladyGuardRequired: null, education: null, uniform: null, ppeExposed: null, ojtAllowance: null, additionalInterview: null, finalInterviewBy: null, ojtDays: null, ...specs },
})
const facts = (dets: DetachmentRequirementRow[], rows: SheetRow[]) =>
  buildUnitFacts(dets, sheetRowsByDetachment(rows, dets.map((d, i) => ({ sheet_row_id: rows[i]?.rowId ?? '', detachment_id: d.id, skip_reason: null }))), (v) => v)

describe('buildUnitFacts suggestions', () => {
  it('suggests a value the app and the sheet agree on', () => {
    expect(facts([det('1', { ojt_days: 3 })], [row('R1', { ojtDays: 3 })]).ojt_days.suggestion).toEqual({ ojt_days: 3 })
  })

  it('suggests nothing when the app says 3 and the sheet says 5, and keeps both', () => {
    const f = facts([det('1', { ojt_days: 3 })], [row('R1', { ojtDays: 5 })]).ojt_days
    expect(f.suggestion).toBeNull()
    expect([f.own[0].value, f.sheet[0].value]).toEqual([{ ojt_days: 3 }, { ojt_days: 5 }])
  })

  it('takes the sheet when the app has no values; N/A is the value "none" and names its site', () => {
    expect(facts([det('1')], [row('R1', { ojtDays: 4 })]).ojt_days.suggestion).toEqual({ ojt_days: 4 })
    const na = facts([det('1')], [row('R1', { none: ['height_req'] })]).height_req
    expect(na.suggestion).toEqual({ height_req: 'None' })
    expect(na.sheet[0].none).toEqual([{ id: '1', name: 'Site 1' }])
  })

  it('does not offer a mistyped OJT number', () => {
    expect(facts([det('1', { ojt_days: 45325 })], []).ojt_days.suggestion).toBeNull()
  })

  it('ignores both rows of a Row ID held twice', () => {
    expect(facts([det('1')], [row('R1', { ojtDays: 4 }), row('R1', { ojtDays: 4 })]).ojt_days.sheet).toEqual([])
  })
})

describe('sameValue follows the save function', () => {
  it('ignores case and spacing but not a non-breaking space, which the database does not collapse', () => {
    expect(sameValue('height_req', { height_req: '5 ft  and up ' }, { height_req: '5 FT and up' })).toBe(true)
    expect(sameValue('height_req', { height_req: '5 ft' }, { height_req: '5\u00a0ft' })).toBe(false)
  })

  it('compares lady guard as one unit: heights count on Yes only', () => {
    const lg = (flag: boolean, height: string | null) => ({ lady_guard_required: flag, lg_height_req: height })
    expect(sameValue('lady_guard', lg(true, "5'3"), lg(true, "5'4"))).toBe(false)
    expect(sameValue('lady_guard', lg(true, null), lg(true, null))).toBe(true)
    expect(sameValue('lady_guard', lg(false, "5'3"), lg(false, null))).toBe(true)
  })
})
