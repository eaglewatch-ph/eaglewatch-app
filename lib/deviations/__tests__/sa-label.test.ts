import { describe, it, expect } from 'vitest'
import { compareBySaGroup, dcHeadingFor, indexGroupingRows, resolveSaLabel, saGroupLabel, UNASSIGNED_SA_KEY } from '../sa-label'

const names = new Map([['emp-sa', 'Cruz, Jane'], ['emp-dc', 'Sefose, Tizuse C.']])

describe('resolveSaLabel', () => {
  it('prefers the Security Assistant junction row over everything else', () => {
    expect(resolveSaLabel({ saEmployeeId: 'emp-sa', dcEmployeeId: 'emp-dc', saNameRaw: 'Legacy' }, names))
      .toEqual({ saKey: 'emp-sa', saName: 'Cruz, Jane' })
  })

  it('names a junction SA whose employee row is unreadable "Unknown SA", keyed by id', () => {
    expect(resolveSaLabel({ saEmployeeId: 'emp-x' }, names)).toEqual({ saKey: 'emp-x', saName: 'Unknown SA' })
  })

  it('falls back to the trimmed legacy sa_name_raw before the DC', () => {
    expect(resolveSaLabel({ saNameRaw: '  Reyes  ', dcEmployeeId: 'emp-dc' }, names))
      .toEqual({ saKey: 'raw:Reyes', saName: 'Reyes' })
  })

  it('a site with no SA groups under its Detachment Commander (Inoza Tower)', () => {
    expect(resolveSaLabel({ saNameRaw: '   ', dcEmployeeId: 'emp-dc' }, names))
      .toEqual({ saKey: 'dc:emp-dc', saName: 'Sefose, Tizuse C.' })
  })

  it('is unassigned when there is neither an SA nor a DC', () => {
    expect(resolveSaLabel({}, names)).toEqual({ saKey: UNASSIGNED_SA_KEY, saName: 'Unassigned' })
  })
})

describe('saGroupLabel', () => {
  it('reads "SA · Name" for an SA, raw name included', () => {
    expect(saGroupLabel('emp-sa', 'Cruz, Jane')).toBe('SA · Cruz, Jane')
    expect(saGroupLabel('raw:Reyes', 'Reyes')).toBe('SA · Reyes')
  })

  it('says Detachment Commander for a DC group', () => {
    expect(saGroupLabel('dc:emp-dc', 'Sefose, Tizuse C.')).toBe('Detachment Commander · Sefose, Tizuse C.')
  })

  it('says plainly when nobody is assigned instead of "SA · Unassigned"', () => {
    expect(saGroupLabel(UNASSIGNED_SA_KEY, 'Unassigned')).toBe('No SA or Detachment Commander')
  })
})

describe('indexGroupingRows', () => {
  it('splits SA and DC rows per detachment and ignores other positions', () => {
    const { saByDet, dcByDet } = indexGroupingRows([
      { detachment_id: 'd1', employee_id: 'a', position: 'Security Assistant' },
      { detachment_id: 'd2', employee_id: 'b', position: 'Detachment Commander' },
      { detachment_id: 'd2', employee_id: 'c', position: 'Assistant Detachment Commander' },
    ])
    expect([...saByDet]).toEqual([['d1', 'a']])
    expect([...dcByDet]).toEqual([['d2', 'b']])
  })

  it('picks the same person every time when a site has two of one position', () => {
    const rows = [
      { detachment_id: 'd1', employee_id: 'z', position: 'Detachment Commander' },
      { detachment_id: 'd1', employee_id: 'm', position: 'Detachment Commander' },
    ]
    expect(indexGroupingRows(rows).dcByDet.get('d1')).toBe('m')
    expect(indexGroupingRows([...rows].reverse()).dcByDet.get('d1')).toBe('m')
  })
})

describe('compareBySaGroup', () => {
  // The table opens a new group whenever saKey changes from one row to the
  // next, so the test is: after sorting, every key forms ONE contiguous run.
  const runs = (rows: { saKey: string }[]) =>
    rows.map((r) => r.saKey).filter((k, i, all) => i === 0 || all[i - 1] !== k)

  it('keeps one person as SA of one site and DC of others in two unbroken groups', () => {
    const rows = [
      { name: 'Alpha', saKey: 'dc:emp-1', saName: 'Juan Cruz' },
      { name: 'Bravo', saKey: 'emp-1', saName: 'Juan Cruz' },
      { name: 'Charlie', saKey: 'dc:emp-1', saName: 'Juan Cruz' },
    ].sort(compareBySaGroup)
    expect(runs(rows)).toHaveLength(2)
    expect(rows.map((r) => r.name)).toEqual(['Alpha', 'Charlie', 'Bravo'])
  })

  it('does not interleave a legacy raw name with an employee of the same name', () => {
    const rows = [
      { name: 'A', saKey: 'raw:Ana Reyes', saName: 'Ana Reyes' },
      { name: 'B', saKey: 'emp-9', saName: 'Ana Reyes' },
      { name: 'C', saKey: 'raw:Ana Reyes', saName: 'Ana Reyes' },
      { name: 'D', saKey: 'emp-9', saName: 'Ana Reyes' },
    ].sort(compareBySaGroup)
    expect(runs(rows)).toHaveLength(2)
  })

  it('orders groups by name, detachments by name within a group, unassigned last', () => {
    const rows = [
      { name: 'Zeta', saKey: UNASSIGNED_SA_KEY, saName: 'Unassigned' },
      { name: 'Mike', saKey: 'emp-2', saName: 'Bea Lim' },
      { name: 'Echo', saKey: 'emp-3', saName: 'Aldo Tan' },
      { name: 'Delta', saKey: 'emp-2', saName: 'Bea Lim' },
      { name: 'Alpha', saKey: undefined, saName: undefined },
    ].sort(compareBySaGroup)
    expect(rows.map((r) => r.name)).toEqual(['Echo', 'Delta', 'Mike', 'Alpha', 'Zeta'])
  })
})

describe('dcHeadingFor — the Detachment Commander heading rule of the admin / SA loader', () => {
  const unassigned = { saKey: UNASSIGNED_SA_KEY, saName: 'Unassigned' }
  it('an unassigned store with a Detachment Commander reads under the DC', () => {
    expect(dcHeadingFor(unassigned, 'emp-dc', names)).toEqual({ saKey: 'dc:emp-dc', saName: 'Sefose, Tizuse C.' })
  })
  it('a store that already has an SA keeps it, DC or not', () => {
    const assigned = { saKey: 'emp-sa', saName: 'Cruz, Jane' }
    expect(dcHeadingFor(assigned, 'emp-dc', names)).toEqual(assigned)
  })
  it('an unassigned store with no Detachment Commander stays unassigned', () => {
    expect(dcHeadingFor(unassigned, undefined, names)).toEqual(unassigned)
    expect(dcHeadingFor(unassigned, null, names)).toEqual(unassigned)
  })
})
