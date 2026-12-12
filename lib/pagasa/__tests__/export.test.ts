import { describe, it, expect } from 'vitest'
import { typhoonCsvRows } from '../export'
import type { TyphoonSite } from '../sites-under-signal'

const sites: TyphoonSite[] = [
  { id: 'a', name: 'Site A', clientId: 'c1', province: 'Albay', level: 2, onDuty: 5, authorized: 6, pooled: false, ownOnDuty: 5 },
  { id: 'b', name: 'Site B', clientId: 'c2', province: 'Catanduanes', level: 4, onDuty: 3, authorized: 4, pooled: false, ownOnDuty: 3 },
]

describe('typhoonCsvRows', () => {
  it('emits a header then highest-signal-first rows', () => {
    const rows = typhoonCsvRows(sites)
    expect(rows[0]).toEqual(['Site', 'Province', 'Signal No.', 'On duty', 'Authorized'])
    expect(rows[1]).toEqual(['Site B', 'Catanduanes', '4', '3', '4'])
    expect(rows[2]).toEqual(['Site A', 'Albay', '2', '5', '6'])
  })

  it('[OOS] adds a Client column when a name map is provided', () => {
    const rows = typhoonCsvRows(sites, new Map([['c1', 'McDonalds'], ['c2', 'Shell']]))
    expect(rows[0]).toEqual(['Site', 'Client', 'Province', 'Signal No.', 'On duty', 'Authorized'])
    expect(rows[1]).toEqual(['Site B', 'Shell', 'Catanduanes', '4', '3', '4'])
  })
})
