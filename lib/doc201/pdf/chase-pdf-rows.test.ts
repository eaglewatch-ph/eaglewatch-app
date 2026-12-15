import { describe, it, expect } from 'vitest'
import { buildChasePdfRows, compileChasePdfRows, compiledNameCell, pdfCellFor, sumChaseCounts } from './chase-pdf-rows'
import { buildGuardDocRows, type Doc201Guard, type Doc201Record } from '@/lib/doc201/portal-rows'
import { DOC201_GRID_KEYS, type Doc201GridKey } from '@/lib/doc201/expiry'

const TODAY = '2026-11-09'
const FAR = '2027-12-31'

const g = (id: string, fullName: string, detachmentId = 'd1'): Doc201Guard => ({
  id, fullName, guardCode: `C-${id}`, position: null, employeeType: 'guard', detachmentId, detachmentName: 'Det One',
})
const allOk = (id: string, skip: Doc201GridKey[] = []): Doc201Record[] =>
  DOC201_GRID_KEYS.filter((k) => !skip.includes(k)).map((k) => ({ employeeId: id, docKey: k, expiryDate: FAR }))

// z: an expired NBI (a date need). b / a: everything in date, so the only thing they could owe HR is a paper original. clean: in date.
const fixture = () => {
  const guards = [g('z', 'Zulu, Zed'), g('b', 'Bravo, Bea'), g('a', 'Alpha, Al'), g('clean', 'Clean, Cy')]
  const records: Doc201Record[] = [
    ...allOk('z', ['nbi_clearance']), { employeeId: 'z', docKey: 'nbi_clearance', expiryDate: '2026-10-01' },
    ...allOk('b'), ...allOk('a'), ...allOk('clean'),
  ]
  return buildGuardDocRows(guards, records, TODAY).rows
}

// Owner 2026-11-12 reversed the 2026-11-11 decision: the compliance pack lists expired / not-filed / due-soon DOCUMENTS only.
describe('buildChasePdfRows', () => {
  it('lists only the guard with a document need: a guard whose only errand is a paper original is NOT on the pack', () => {
    const { rows } = buildChasePdfRows({ docRows: fixture(), typesFilter: undefined })
    expect(rows.map((r) => r.name)).toEqual(['Zulu, Zed'])
    expect(rows.every((r) => r.needs.length > 0)).toBe(true)
  })

  it('counts: guards is the listed rows; there is no originals figure at all', () => {
    const { counts } = buildChasePdfRows({ docRows: fixture(), typesFilter: undefined })
    expect(counts).toEqual({ expiredDocs: 1, expiringDocs: 0, missingDocs: 0, guards: 1, expiredGuards: 1, missingGuards: 0, expiringGuards: 0 })
  })

  it('follows the document selection: an excluded document gives no need and drops a guard left with nothing', () => {
    const { rows, counts } = buildChasePdfRows({ docRows: fixture(), typesFilter: ['drug_test'] })
    expect(rows).toEqual([])
    expect(counts).toEqual({ expiredDocs: 0, expiringDocs: 0, missingDocs: 0, guards: 0, expiredGuards: 0, missingGuards: 0, expiringGuards: 0 })
  })

  it('a printed row carries no original-copy fields', () => {
    const { rows } = buildChasePdfRows({ docRows: fixture(), typesFilter: undefined })
    expect(rows[0]).not.toHaveProperty('bringByKey')
    expect(rows[0]).not.toHaveProperty('otherOriginals')
  })
})

describe('pdfCellFor', () => {
  it('prints the need, else pending, else nothing — and never the bring-original wording', () => {
    const cells = [
      pdfCellFor({ text: '142d over', tone: 'amber' }, false),
      pdfCellFor({ text: 'Not filed', tone: 'red' }, false),
      pdfCellFor(undefined, true),
      pdfCellFor(undefined, false),
    ]
    expect(cells[0]).toEqual({ line1: { text: '142d over', tone: 'amber' } })
    expect(cells[2]).toEqual({ line1: { text: 'pending', tone: 'muted' } })
    expect(cells[3]).toEqual({})
    expect(JSON.stringify(cells).toLowerCase()).not.toContain('bring orig')
  })
})

// Compiled list (?layout=list): one row list over several detachments, "Guard Name - Detachment".
describe('compileChasePdfRows / sumChaseCounts', () => {
  const site = (name: string, guards: Array<[string, string]>) => {
    const gs = guards.map(([id, fullName]) => ({ ...g(id, fullName), detachmentName: name }))
    const records: Doc201Record[] = gs.flatMap((x) => [...allOk(x.id, ['nbi_clearance']), { employeeId: x.id, docKey: 'nbi_clearance' as const, expiryDate: '2026-10-01' }])
    return { detachmentName: name, ...buildChasePdfRows({ docRows: buildGuardDocRows(gs, records, TODAY).rows, typesFilter: undefined }) }
  }
  const a = site('Mcd Aklan', [['a1', 'Zulu, Zed'], ['a2', 'Alpha, Al']])
  const b = site('Mcd Bataan', [['b1', 'Bravo, Bea']])

  it('keeps detachment order, then each detachment\'s own guard order (the Excel "All guards" order), with the detachment on the name cell', () => {
    const rows = compileChasePdfRows([a, b])
    expect(rows.map((r) => r.name)).toEqual([
      ...a.rows.map((r) => `${r.name} - Mcd Aklan`),
      'Bravo, Bea - Mcd Bataan',
    ])
    expect(rows).toHaveLength(3)
  })
  it('lists a guard who is at two stores once per store', () => {
    const rows = compileChasePdfRows([site('Mcd Aklan', [['x', 'Cruz, Ana']]), site('Mcd Bataan', [['x', 'Cruz, Ana']])])
    expect(rows.map((r) => r.name)).toEqual(['Cruz, Ana - Mcd Aklan', 'Cruz, Ana - Mcd Bataan'])
  })
  it('changes only the name: needs, pending, tally and code are the per-detachment row\'s own', () => {
    const [first] = compileChasePdfRows([a])
    expect({ ...first, name: a.rows[0].name }).toEqual(a.rows[0])
  })
  it('compiledNameCell is "Guard Name - Detachment"', () => {
    expect(compiledNameCell('Dela Cruz, Juan', 'Mcd Aklan')).toBe('Dela Cruz, Juan - Mcd Aklan')
  })
  it('sums the counts of every detachment (guards = rows listed); nothing = zeros', () => {
    expect(sumChaseCounts([a, b])).toEqual({
      expiredDocs: a.counts.expiredDocs + b.counts.expiredDocs, expiringDocs: a.counts.expiringDocs + b.counts.expiringDocs,
      missingDocs: a.counts.missingDocs + b.counts.missingDocs, guards: 3,
      expiredGuards: a.counts.expiredGuards + b.counts.expiredGuards, missingGuards: a.counts.missingGuards + b.counts.missingGuards,
      expiringGuards: a.counts.expiringGuards + b.counts.expiringGuards,
    })
    expect(sumChaseCounts([])).toEqual({ expiredDocs: 0, expiringDocs: 0, missingDocs: 0, guards: 0, expiredGuards: 0, missingGuards: 0, expiringGuards: 0 })
  })
})
