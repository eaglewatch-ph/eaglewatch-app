import { describe, it, expect } from 'vitest'
import { contentHash } from '../row-ref'
import type { SheetRow } from '../types'

function row(o: Partial<SheetRow> = {}): SheetRow {
  return {
    line: 5, site: 'The Columns', siteCarriedForward: false,
    reportedBy: 'SO Tumanek', reportedDateRaw: '10/26/21',
    receivedBy: 'AA', receivedDateRaw: '10/26/21', informed: false,
    increase: true, decrease: false, permanent: false, temporary: true,
    postDescription: 'Perimeter Parking', dsHead: null, dsHour: null, nsHead: null, nsHour: null,
    startDateRaw: '1-Nov-2021', endDateRaw: '30-Nov-2021',
    idofNumber: '11-11-2021-01', idofTypeRaw: 'Viber', remarks: null, grid: null,
    ...o,
  }
}

describe('contentHash', () => {
  it('is stable for identical content regardless of line number', () => {
    expect(contentHash(row({ line: 5 }))).toBe(contentHash(row({ line: 99 })))
  })
  it('changes when any content field changes', () => {
    expect(contentHash(row())).not.toBe(contentHash(row({ dsHead: 2 })))
    expect(contentHash(row())).not.toBe(contentHash(row({ site: 'UP HUB' })))
  })
  it('is 16 lowercase hex chars', () => {
    expect(contentHash(row())).toMatch(/^[0-9a-f]{16}$/)
  })
})
