import { describe, expect, it } from 'vitest'
import { buildImportPreview, makeOptionCanon, pickUnits, siteDetail, toPreviewItems, type DetachmentSpecRow } from '../import-plan'
import type { SheetRow } from '../types'

const blankSpecs = { experienceYears: null, heightSg: null, heightLg: null, ladyGuardRequired: null, education: null, uniform: null, ppeExposed: null, ojtAllowance: null, additionalInterview: null, finalInterviewBy: null, ojtDays: null }
const row = (o: Omit<Partial<SheetRow>, 'specs'> & { specs?: Partial<SheetRow['specs']> } = {}): SheetRow => ({
  rowNumber: 5, rowId: 'R1', status: 'operational', isLive: true, name: 'Test Site', batch: null, relieverRatio: null, dsCount: null, nsCount: null,
  dsIn: null, nsOut: null, supervisorDayOff: null, weekly: null, reductions: null, errors: [], ...o, specs: { ...blankSpecs, ...(o.specs ?? {}) },
})
const det = (o: Partial<DetachmentSpecRow> = {}): DetachmentSpecRow => ({
  id: 'd1', name: 'Test Site', batch_id: null, reliever_ratio: '5:1', min_years_experience: null, height_req: null, lady_guard_required: false,
  lg_height_req: null, education_req: null, uniform_type: null, ppe_exposed: null, ojt_allowance: null, additional_req: null, final_interview_by: null, ojt_days: null, ...o,
})
const links = [{ sheet_row_id: 'R1', detachment_id: 'd1', skip_reason: null }]
const batches = [{ id: 'b16', batch_number: 16 }]
const preview = (r: SheetRow, d = det()) => buildImportPreview([r], links, [d], batches)
const fields = (p: ReturnType<typeof preview>) => p.flatMap((x) => x.changes.map((c) => c.field))

// Failure caught: the preview row dropping the location, or using the client even when a city exists (the picker shows the city first), so same-named sites stay identical.
describe('siteDetail', () => {
  it('is city · area like the picker, else the client, else empty; the preview row carries it', () => {
    expect(siteDetail({ city: 'Makati', area: 'Poblacion' })).toBe('Makati · Poblacion')
    expect(siteDetail({ city: 'Makati', clients: { name: 'Acme' } })).toBe('Makati')
    expect(siteDetail({ city: null, area: '', clients: { name: 'Acme' } })).toBe('Acme')
    expect(siteDetail({ city: null })).toBe('')
    // a whitespace-only city/area is blank: it must not hide the client or leave a dash with no visible detail
    expect(siteDetail({ city: '  ', area: ' ', clients: { name: 'Acme' } })).toBe('Acme')
    expect(siteDetail({ city: ' Makati ', area: '  ' })).toBe('Makati')
    expect(siteDetail({ city: ' ', area: '', clients: { name: '  ' } })).toBe('')
    expect(preview(row({ specs: { heightSg: "5'6" } }), det({ city: 'Cebu City' }))[0].detachmentDetail).toBe('Cebu City')
  })
})

describe('buildImportPreview', () => {
  it('blank sheet cell produces no change', () => {
    expect(preview(row(), det({ height_req: "5'6", ojt_days: 10 }))).toEqual([])
  })

  it('app empty is a fill, app different is a change', () => {
    const p = preview(row({ specs: { heightSg: "5'6", ojtDays: 20 } }), det({ ojt_days: 10 }))
    const by = Object.fromEntries(p[0].changes.map((c) => [c.field, c.kind]))
    expect(by).toEqual({ height_req: 'fill', ojt_days: 'change' })
  })

  it("education 'HS, 3rd Yr' equals sheet ['3rd Yr','HS'] and a false/0 sheet value is a real change", () => {
    expect(preview(row({ specs: { education: ['3rd Yr', 'HS'] } }), det({ education_req: 'HS, 3rd Yr' }))).toEqual([])
    const p = preview(row({ specs: { ppeExposed: false, ojtDays: 0 } }), det({ ppe_exposed: true, ojt_days: 5 }))
    expect(p[0].changes.map((c) => [c.field, c.value])).toEqual(expect.arrayContaining([['ppe_exposed', false], ['ojt_days', 0]]))
  })

  it('unknown batch number is a row error, not a change; a known one resolves to the batch id', () => {
    const bad = preview(row({ batch: 17 }))
    expect(bad[0].errors).toContain("Batch 17 doesn't exist in the app")
    expect(fields(bad)).toEqual([])
    const ok = preview(row({ batch: 16 }))
    expect(ok[0].changes[0]).toMatchObject({ field: 'batch_id', sheet: 16, value: 'b16', kind: 'fill' })
  })

  it('unlinked, terminated and repeated-Row-ID rows are not in the preview', () => {
    const s = { heightSg: "5'6" }
    expect(buildImportPreview([row({ specs: s })], [], [det()], batches)).toEqual([])
    expect(preview(row({ isLive: false, specs: s }))).toEqual([])
    expect(buildImportPreview([row({ specs: s }), row({ specs: s, rowNumber: 6 })], links, [det()], batches)).toEqual([])
  })

  it('a sheet uniform that is an old spelling of the stored canonical label is no change, and a different one is offered as the canonical label', () => {
    const canon = makeOptionCanon([{ id: 'o1', label: 'Barong Tagalog' }], [{ option_id: 'o1', alias_norm: 'barong' }])
    const r = row({ specs: { uniform: 'Barong' } })
    expect(buildImportPreview([r], links, [det({ uniform_type: 'Barong Tagalog' })], batches, canon)).toEqual([])
    const p = buildImportPreview([r], links, [det({ uniform_type: 'Type A' })], batches, canon)
    expect(p[0].changes[0]).toMatchObject({ field: 'uniform_type', value: 'Barong Tagalog' })
  })

  it('a link that points at a terminated detachment gives no preview (the link survives termination, the import must not)', () => {
    expect(preview(row({ specs: { heightSg: "5'6" } }), det({ status: 'terminated' }))).toEqual([])
  })

  // Failure caught: a combined sheet row linked to two sites previewed only one of them (a Map keyed by sheet row kept the last link), so the other
  // site never received the sheet's job specs.
  it('a combined row linked to two sites previews once per site, each against its own saved values; a terminated site is left out', () => {
    const two = [
      { sheet_row_id: 'R1', detachment_id: 'd1', skip_reason: null },
      { sheet_row_id: 'R1', detachment_id: 'd2', skip_reason: null },
      { sheet_row_id: 'R1', detachment_id: 'd3', skip_reason: null },
    ]
    const dets = [det({ id: 'd1', name: 'Site A', height_req: null }), det({ id: 'd2', name: 'Site B', height_req: "5'4" }), det({ id: 'd3', name: 'Site C', status: 'terminated' })]
    const p = buildImportPreview([row({ name: 'Site A / Site B / Site C', specs: { heightSg: "5'6" } })], two, dets, batches)
    expect(p.map((x) => [x.detachmentId, x.changes[0].kind])).toEqual([['d1', 'fill'], ['d2', 'change']])
    expect(toPreviewItems(p).map((i) => [i.sheet_row_id, i.detachment_id, i.field])).toEqual([['R1', 'd1', 'height_req'], ['R1', 'd2', 'height_req']])
  })

  it('lady guard group is ONE unit with ONE kind: untouched fill ticks as a whole', () => {
    const p = preview(row({ specs: { ladyGuardRequired: true, heightLg: "5'3" } }))
    const units = pickUnits(p[0])
    expect(units).toHaveLength(1)
    expect(units[0]).toMatchObject({ key: 'lg', kind: 'fill', fields: ['lady_guard_required', 'lg_height_req'] })
    expect(toPreviewItems(p).map((i) => i.group)).toEqual(['lg', 'lg'])
  })

  it('flag already true + a new height is one height item; a different stored height makes the unit a change', () => {
    const only = preview(row({ specs: { ladyGuardRequired: true, heightLg: "5'3" } }), det({ lady_guard_required: true }))
    expect(fields(only)).toEqual(['lg_height_req'])
    const changed = preview(row({ specs: { ladyGuardRequired: true, heightLg: "5'3" } }), det({ lg_height_req: "5'1" }))
    expect(pickUnits(changed[0])[0].kind).toBe('change')
  })

  // Failure caught: a lone flag pick enabling the requirement at a height the sheet does not name (the saved one changed after preview).
  it('a flag-only item carries the saved height it was planned against; a pair of items does not', () => {
    const lone = preview(row({ specs: { ladyGuardRequired: true, heightLg: "5'3" } }), det({ lg_height_req: "5'3" }))
    expect(fields(lone)).toEqual(['lady_guard_required'])
    expect(toPreviewItems(lone)[0]).toMatchObject({ field: 'lady_guard_required', lg_height_app: "5'3" })
    const both = preview(row({ specs: { ladyGuardRequired: true, heightLg: "5'3" } }))
    expect(toPreviewItems(both).every((i) => !('lg_height_app' in i))).toBe(true)
  })

  it('LG N/A with the flag already false gives no item and never touches the stored height; with the flag true it gives only the flag', () => {
    expect(preview(row({ specs: { ladyGuardRequired: false } }), det({ lg_height_req: "5'3" }))).toEqual([])
    const p = preview(row({ specs: { ladyGuardRequired: false } }), det({ lady_guard_required: true, lg_height_req: "5'3" }))
    expect(fields(p)).toEqual(['lady_guard_required'])
    expect(p[0].changes[0].value).toBe(false)
  })
})
