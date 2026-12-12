import { describe, expect, it } from 'vitest'
import fixture from './fixtures/job-specs.json'
import { parseJobSpecs } from '../parse'
import { MasterSheetConfigError, MasterSheetLayoutError } from '../types'

// Fixture: the sheet's real header LABELS plus synthetic rows with made-up names (no sheet content).
const FROM = 'Zulu Boundary'
const parse = (v: string[][]) => parseJobSpecs(v, FROM)
const values = (): string[][] => (fixture as string[][]).map((r) => [...r])
const byName = (rows: ReturnType<typeof parseJobSpecs>['rows'], name: string) => rows.find((r) => r.name === name)!

describe('parseJobSpecs', () => {
  it('locates columns from the real header rows', () => {
    const { rows } = parse(values())
    expect(rows).toHaveLength(10)
    const a = byName(rows, 'Alpha Test Site')
    expect(a).toMatchObject({ rowId: 'RID-001', status: 'operational', isLive: true, batch: 16, relieverRatio: '5:1', dsCount: 4, nsCount: 2, dsIn: '06:00', nsOut: '06:00' })
    expect(a.weekly?.ds).toEqual([4, 4, 4, 4, 4, 4, 4])
    expect(a.reductions?.ds[5]).toBe(2)
    expect(a.specs).toMatchObject({ heightSg: "5'6", uniform: 'Type A', ppeExposed: true, ojtAllowance: false, ojtDays: 15, finalInterviewBy: 'Client' })
  })

  it("throws MasterSheetLayoutError naming 'OJT (Days)' when that header is renamed", () => {
    const v = values()
    v[2][116] = 'OJT length'
    expect(() => parse(v)).toThrowError(MasterSheetLayoutError)
    try {
      parse(v)
    } catch (e) {
      expect((e as MasterSheetLayoutError).missing).toEqual(['OJT (Days)'])
    }
  })

  it('marks Zulu Boundary and every later row terminated even when Status says SUB-DETACHMENT', () => {
    const { rows } = parse(values())
    expect(byName(rows, 'Zulu Boundary Test Row')).toMatchObject({ isLive: false, status: 'terminated' })
    expect(byName(rows, 'India After Boundary')).toMatchObject({ isLive: false, status: 'terminated' })
    expect(byName(rows, 'Hotel Single Post')).toMatchObject({ isLive: true, status: 'single_post' })
    expect(byName(rows, 'Delta Test Sub')).toMatchObject({ isLive: true, status: 'sub' })
  })

  it('without MASTER_SHEET_TERMINATED_FROM the parse fails closed as not configured', () => {
    expect(() => parseJobSpecs(values(), '')).toThrowError(MasterSheetConfigError)
    expect(() => parseJobSpecs(values(), undefined)).toThrowError(MasterSheetConfigError)
  })

  it('fails when the boundary row is missing', () => {
    const v = values().filter((r) => !r[3].startsWith(FROM))
    expect(() => parse(v)).toThrowError(MasterSheetLayoutError)
  })

  it("LG N/A means no lady guard; LG 5'3 means required", () => {
    const { rows } = parse(values())
    expect(byName(rows, 'Alpha Test Site').specs).toMatchObject({ ladyGuardRequired: false, heightLg: null })
    expect(byName(rows, 'Bravo / Charlie Test Site').specs).toMatchObject({ ladyGuardRequired: true, heightLg: "5'3" })
  })

  it('a blank LG cell is no change (null), not "no lady guard"', () => {
    const v = values()
    v[4][104] = ''
    expect(parse(v).rows[0].specs).toMatchObject({ ladyGuardRequired: null, heightLg: null })
  })

  it("education TRUE flags become ['HS','3rd Yr','4th Yr']", () => {
    expect(byName(parse(values()).rows, 'Alpha Test Site').specs.education).toEqual(['HS', '3rd Yr', '4th Yr'])
  })

  it('OJT 45325 becomes a row error, ojtDays null', () => {
    const r = byName(parse(values()).rows, 'Delta Test Sub')
    expect(r.specs.ojtDays).toBeNull()
    expect(r.errors).toContain('OJT days "45325" is not a number of days')
    expect(r.batch).toBeNull()
  })

  it('blank Row ID is kept as null and reported in problems', () => {
    const { rows, problems } = parse(values())
    expect(byName(rows, 'Echo No Row ID').rowId).toBeNull()
    expect(problems.some((p) => p.includes('Echo No Row ID') && p.includes('no Row ID'))).toBe(true)
  })

  it('duplicate Row ID listed in problems', () => {
    const { problems } = parse(values())
    expect(problems.filter((p) => p.includes('repeats Row ID RID-005'))).toHaveLength(2)
  })
})
