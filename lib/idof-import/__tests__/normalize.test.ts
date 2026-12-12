import { describe, it, expect } from 'vitest'
import { expandRows } from '../normalize'
import type { SheetRow } from '../types'

function row(o: Partial<SheetRow> = {}): SheetRow {
  return {
    line: 5, site: 'Site A', siteCarriedForward: false,
    reportedBy: 'SO Tumanek', reportedDateRaw: '10/26/21',
    receivedBy: 'AA', receivedDateRaw: '10/28/21', informed: true,
    increase: true, decrease: false, permanent: true, temporary: false,
    postDescription: 'Gate 1', dsHead: 2, dsHour: 12, nsHead: null, nsHour: null,
    startDateRaw: '1-Nov-2021', endDateRaw: null,
    idofNumber: '11-11-2021-01', idofTypeRaw: 'Viber', remarks: 'note', grid: null,
    ...o,
  }
}

describe('expandRows', () => {
  it('maps a flat day-only row to one day item, head replicated across the week', () => {
    const items = expandRows([row()])
    expect(items).toHaveLength(1)
    const it0 = items[0]
    expect(it0).toMatchObject({
      shift: 'day', requestType: 'increase', postType: 'permanent',
      postAssignment: 'Gate 1', startDate: '2021-11-01', endDate: null,
      hoursPerDay: 12, idofNumber: '11-11-2021-01', idofType: 'viber',
      reportedBy: 'SO Tumanek', reportedDate: '2021-10-26',
      receivedBy: 'AA', receivedDate: '2021-10-28', informed: true, flags: [],
    })
    expect(it0.counts).toEqual({ mon: 2, tue: 2, wed: 2, thu: 2, fri: 2, sat: 2, sun: 2 })
    expect(it0.rowRef).toMatch(/^[0-9a-f]{16}:1:day$/)
  })

  it('expands a both-shift row into day + night items with their own hours', () => {
    const items = expandRows([row({ dsHead: 1, dsHour: 10, nsHead: 2, nsHour: 12 })])
    expect(items.map((i) => i.shift)).toEqual(['day', 'night'])
    expect(items[0].hoursPerDay).toBe(10)
    expect(items[1].hoursPerDay).toBe(12)
    expect(items[1].counts.mon).toBe(2)
    expect(items[0].rowRef.endsWith(':day')).toBe(true)
    expect(items[1].rowRef.endsWith(':night')).toBe(true)
  })

  it('prefers the per-DOW grid over flat heads when present', () => {
    const items = expandRows([row({
      dsHead: 9, // ignored — grid wins
      grid: { ds: [12, 12, null, null, null, null, null], ns: [null, null, null, null, null, null, null] },
    })])
    expect(items).toHaveLength(1)
    expect(items[0].counts).toEqual({ mon: 12, tue: 12, wed: 0, thu: 0, fri: 0, sat: 0, sun: 0 })
  })

  it('imports a no-headcount row as one zero-count day item, flagged', () => {
    const items = expandRows([row({ dsHead: null, nsHead: null })])
    expect(items).toHaveLength(1)
    expect(items[0].counts.mon).toBe(0)
    expect(items[0].flags.join(' ')).toContain('no headcount')
  })

  it('flags tick ambiguity and defaults: both inc+dec, neither, no post type', () => {
    const both = expandRows([row({ increase: true, decrease: true })])[0]
    expect(both.requestType).toBe('increase')
    expect(both.flags.join(' ')).toContain('both Increase and Decrease')

    const neither = expandRows([row({ increase: false, decrease: false })])[0]
    expect(neither.requestType).toBe('increase')
    expect(neither.flags.join(' ')).toContain('no Increase/Decrease')

    const noPost = expandRows([row({ permanent: false, temporary: false })])[0]
    expect(noPost.postType).toBe('permanent')
    expect(noPost.flags.join(' ')).toContain('no Permanent/Temporary')
  })

  it('falls back start -> reported -> received and flags; leaves null when nothing parses', () => {
    const rep = expandRows([row({ startDateRaw: null })])[0]
    expect(rep.startDate).toBe('2021-10-26')
    expect(rep.flags.join(' ')).toContain('start date')

    const none = expandRows([row({ startDateRaw: 'Tentative', reportedDateRaw: null, receivedDateRaw: null })])[0]
    expect(none.startDate).toBeNull()
    expect(none.flags.join(' ')).toContain('no parseable')
  })

  it('lowercase-maps idof_type, nulls + flags unknown values; defaults post_assignment + hours', () => {
    const ok = expandRows([row({ idofTypeRaw: 'Email' })])[0]
    expect(ok.idofType).toBe('email')
    const bad = expandRows([row({ idofTypeRaw: 'Fax' })])[0]
    expect(bad.idofType).toBeNull()
    expect(bad.flags.join(' ')).toContain('IDOF type')
    const dflt = expandRows([row({ postDescription: null, dsHour: null })])[0]
    expect(dflt.postAssignment).toBe('General')
    expect(dflt.hoursPerDay).toBe(12)
  })

  it('gives duplicate identical rows distinct occurrence suffixes', () => {
    const items = expandRows([row(), row({ line: 6 })])
    expect(items[0].rowRef).toMatch(/:1:day$/)
    expect(items[1].rowRef).toMatch(/:2:day$/)
  })
})
