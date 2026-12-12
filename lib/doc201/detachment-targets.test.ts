import { describe, it, expect } from 'vitest'
import {
  asBacklogTarget, distanceToTarget, indexDetachmentTargets, parseTargetCsv,
  resolveDetachmentTargetRow, seedTargetsFromBacklog, splitCsvLine,
} from './detachment-targets'
import { foldTargetAgainst } from './backlog-target'

describe('resolveDetachmentTargetRow', () => {
  it('resolves a well-formed row', () => {
    expect(resolveDetachmentTargetRow({
      detachment_id: 'd1', target_value: 400, target_month: '2026-12', updated_at: 'x',
    })).toEqual({ detachmentId: 'd1', value: 400, month: '2026-12', updatedAt: 'x' })
  })

  it('refuses a malformed month or value rather than rendering it', () => {
    expect(resolveDetachmentTargetRow({ detachment_id: 'd1', target_value: 400, target_month: 'Dec' })).toBeNull()
    expect(resolveDetachmentTargetRow({ detachment_id: 'd1', target_value: -1, target_month: '2026-12' })).toBeNull()
    expect(resolveDetachmentTargetRow({ detachment_id: 'd1', target_value: 1.5, target_month: '2026-12' })).toBeNull()
    expect(resolveDetachmentTargetRow({ target_value: 1, target_month: '2026-12' })).toBeNull()
    expect(resolveDetachmentTargetRow(null)).toBeNull()
  })
})

describe('indexDetachmentTargets', () => {
  it('keys by detachment id and drops unusable rows', () => {
    const m = indexDetachmentTargets([
      { detachment_id: 'a', target_value: 1, target_month: '2026-12' },
      { detachment_id: 'b', target_value: 2, target_month: 'nope' },
      null,
    ])
    expect([...m.keys()]).toEqual(['a'])
  })
})

describe('distance + fold', () => {
  const t = { detachmentId: 'd1', value: 400, month: '2026-12', updatedAt: null }

  it('is positive while the site is above target', () => {
    expect(distanceToTarget(612, t)).toBe(212)
    expect(distanceToTarget(400, t)).toBe(0)
    expect(distanceToTarget(300, t)).toBe(-100)
    expect(distanceToTarget(612, null)).toBeNull()
  })

  it('folds through the SHARED status helper, not a second copy', () => {
    const s = foldTargetAgainst(asBacklogTarget(t), '2026-08', 612)!
    expect(s.state).toBe('tracking')
    expect(s.gap).toBe(212)
    expect(foldTargetAgainst(asBacklogTarget(t), '2026-12', 612)!.state).toBe('overdue')
    expect(foldTargetAgainst(asBacklogTarget(t), '2026-08', 320)!.state).toBe('met')
  })
})

describe('seedTargetsFromBacklog', () => {
  const sites = [
    { detachmentId: 'a', backlog: 612 },
    { detachmentId: 'b', backlog: 100 },
    { detachmentId: 'clean', backlog: 0 },
  ]

  it('cuts each backlog by the given percentage, rounding DOWN', () => {
    const out = seedTargetsFromBacklog(sites, 25, '2026-12')
    expect(out).toEqual([
      { detachmentId: 'a', value: 459, month: '2026-12' }, // floor(612 * 0.75)
      { detachmentId: 'b', value: 75, month: '2026-12' },
    ])
  })

  it('skips sites with no backlog — a 0 target on a clean site is permanent noise', () => {
    expect(seedTargetsFromBacklog(sites, 50, '2026-12').map((r) => r.detachmentId)).toEqual(['a', 'b'])
  })

  it('returns nothing for an out-of-range cut or a malformed month', () => {
    expect(seedTargetsFromBacklog(sites, 0, '2026-12')).toEqual([])
    expect(seedTargetsFromBacklog(sites, 100, '2026-12')).toEqual([])
    expect(seedTargetsFromBacklog(sites, -5, '2026-12')).toEqual([])
    expect(seedTargetsFromBacklog(sites, 25, 'December')).toEqual([])
  })
})

describe('splitCsvLine', () => {
  it('honours quoted fields containing commas', () => {
    expect(splitCsvLine('d1,"McDonald\'s Ayala, North Exchange",612'))
      .toEqual(['d1', "McDonald's Ayala, North Exchange", '612'])
  })

  it('unescapes a doubled quote', () => {
    expect(splitCsvLine('a,"say ""hi""",1')).toEqual(['a', 'say "hi"', '1'])
  })
})

describe('parseTargetCsv', () => {
  const header = 'Detachment ID,Detachment,Current backlog,Guards,Target,Target month'

  it('round-trips what the export writes', () => {
    const { rows, errors } = parseTargetCsv(
      `${header}\nd1,UP-Ayala TechnoHub,612,153,450,2026-12\nd2,Store 126,419,141,300,2027-01`,
      '2026-09',
    )
    expect(errors).toEqual([])
    expect(rows).toEqual([
      { detachmentId: 'd1', value: 450, month: '2026-12' },
      { detachmentId: 'd2', value: 300, month: '2027-01' },
    ])
  })

  it('matches columns by HEADER NAME, so reordering is fine', () => {
    const { rows, errors } = parseTargetCsv('Target,Detachment ID\n450,d1', '2026-09')
    expect(errors).toEqual([])
    expect(rows).toEqual([{ detachmentId: 'd1', value: 450, month: '2026-09' }])
  })

  it('falls back to the supplied month when there is no month column', () => {
    const { rows } = parseTargetCsv('Detachment ID,Target\nd1,450', '2026-09')
    expect(rows[0].month).toBe('2026-09')
  })

  it('leaves a row with an empty Target alone rather than erroring', () => {
    const { rows, errors } = parseTargetCsv(`${header}\nd1,X,1,1,,\nd2,Y,1,1,50,2026-12`, '2026-09')
    expect(errors).toEqual([])
    expect(rows.map((r) => r.detachmentId)).toEqual(['d2'])
  })

  it('strips the formula-injection text marker Excel writes back', () => {
    // Our own escaper prefixes a `+`/`-` leading cell with `'`; a round trip
    // through a spreadsheet brings it back and must still parse.
    const { rows, errors } = parseTargetCsv("Detachment ID,Target\nd1,'450", '2026-09')
    expect(errors).toEqual([])
    expect(rows[0].value).toBe(450)
  })

  it('reports every bad line rather than importing the good half', () => {
    const { rows, errors } = parseTargetCsv(
      `${header}\nd1,X,1,1,lots,2026-12\nd2,Y,1,1,50,December\nd3,Z,1,1,50,2026-12`,
      '2026-09',
    )
    expect(errors.map((e) => e.line)).toEqual([2, 3])
    expect(rows).toHaveLength(1) // the caller rejects the whole paste on any error
  })

  it('flags a duplicate detachment instead of silently applying the last row', () => {
    const { errors } = parseTargetCsv('Detachment ID,Target\nd1,10\nd1,20', '2026-09')
    expect(errors).toHaveLength(1)
    expect(errors[0].reason).toContain('Duplicate')
  })

  it('rejects a header with no recognisable columns', () => {
    const { rows, errors } = parseTargetCsv('Name,Value\nfoo,1', '2026-09')
    expect(rows).toEqual([])
    expect(errors[0].reason).toContain('Detachment ID')
  })

  it('rejects an empty paste', () => {
    expect(parseTargetCsv('   ', '2026-09').errors).toHaveLength(1)
  })
})
