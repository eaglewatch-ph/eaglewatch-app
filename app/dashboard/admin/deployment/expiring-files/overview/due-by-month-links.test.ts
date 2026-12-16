import { describe, expect, it } from 'vitest'
import {
  expiringLicenceHref, expiringRecordsHref, isCurrentMonth, linkedKeys, monthLicenceHref, monthRecordsHref, monthTypeRecordsHref, overdueLicenceHref, overdueRecordsHref, restOfMonthLabel,
} from './due-by-month-links'
import { applyRecordFilters } from '../records-query'
import { parseLicenceListParams } from '@/lib/doc201/licence-list'
import { buildExpiringStrip, STRIP_WINDOWS } from '@/lib/doc201/strip'
import { addDaysPHT, monthBoundsPHT } from '@/lib/datetime/pht'

describe('linkedKeys', () => {
  it('drops the licence from every view; a License-only pick links nothing', () => {
    expect(linkedKeys('lesc')).toEqual([])
    expect(linkedKeys('all')).not.toContain('lesc')
    expect(linkedKeys('all')).toHaveLength(8)
    expect(linkedKeys('clinic')).toEqual(['medical_cert', 'chest_xray'])
  })
})

describe('hrefs', () => {
  const keys = linkedKeys('clearances')
  it('a future month carries the documents and leaves renewals in review out, with no rest-of-month bound', () => {
    expect(monthRecordsHref('2026-12', '2026-11-13', keys)).toBe(`?tab=records&month=2026-12&docs=${keys.join(',')}&pending=0`)
  })

  it('the CURRENT month starts today ("rest of the month")', () => {
    expect(monthRecordsHref('2026-11', '2026-11-13', keys)).toBe(`?tab=records&month=2026-11&from=2026-11-13&docs=${keys.join(',')}&pending=0`)
    expect(monthTypeRecordsHref('2026-11', '2026-11-13', 't1')).toBe('?tab=records&month=2026-11&from=2026-11-13&type=t1&pending=0')
    expect(restOfMonthLabel('2026-11', '2026-11-13', 'Nov')).toBe('rest of Nov')
    expect(restOfMonthLabel('2026-12', '2026-11-13', 'Dec')).toBeNull()
  })

  it('year rollover: December is current in December, January is next year\'s and unbounded below', () => {
    expect(isCurrentMonth('2026-12', '2026-12-31')).toBe(true)
    expect(monthRecordsHref('2027-01', '2026-12-31', keys)).not.toContain('from=')
    expect(isCurrentMonth('2027-01', '2026-12-31')).toBe(false)
  })

  it('Overdue = the expired window, the same documents, renewals in review left out; License only has no link', () => {
    expect(overdueRecordsHref(keys)).toBe(`?tab=records&window=expired&docs=${keys.join(',')}&pending=0`)
    expect(overdueRecordsHref([])).toBeNull()
    expect(monthRecordsHref('2026-12', '2026-11-13', [])).toBeNull()
  })

  it('R2-B1/R2-F1: an Expiring soon window opens the record documents only (the strip figure), renewals in review kept (no pending=0)', () => {
    const all = linkedKeys('all')
    for (const w of [7, 14, 30]) {
      expect(expiringRecordsHref(w)).toBe(`?tab=records&window=${w}&docs=${all.join(',')}`)
      expect(expiringRecordsHref(w)).not.toContain('pending=')
      expect(expiringRecordsHref(w)).not.toContain('lesc')
    }
    expect(expiringRecordsHref(30, [])).toBe('?tab=records&window=30')
  })
})

// The link's filters, applied by the real records filter to a fake builder, against the calendar's own bucketing.
describe('link destination = calendar bucket', () => {
  const TODAY = '2026-11-13'
  const params = (href: string) => Object.fromEntries(new URLSearchParams(href.slice(1)))
  const bounds = (href: string) => {
    const calls: { fn: string; args: unknown[] }[] = []
    const q: Record<string, unknown> = {}
    for (const fn of ['eq', 'neq', 'not', 'or', 'lt', 'lte', 'gte', 'order', 'in', 'is']) q[fn] = (...args: unknown[]) => { calls.push({ fn, args }); return q }
    applyRecordFilters(q, params(href), TODAY)
    const get = (fn: string) => calls.find((c) => c.fn === fn && c.args[0] === 'expiry_date')?.args[1]
    return { gte: get('gte'), lt: get('lt'), pendingExcluded: calls.some((c) => c.fn === 'is' && c.args[0] === 'pending_renewal_id'), calls }
  }

  it('an earlier expiry this month is in Overdue (lt today), NOT in the rest-of-month link', () => {
    const earlier = '2026-11-02'
    const rest = bounds(monthRecordsHref('2026-11', TODAY, linkedKeys('all'))!)
    expect(rest.gte).toBe(TODAY)
    expect(earlier >= (rest.gte as string)).toBe(false)
    const overdue = bounds(overdueRecordsHref(linkedKeys('all'))!)
    expect(overdue.lt).toBe(TODAY)
    expect(earlier < (overdue.lt as string)).toBe(true)
  })

  it('PHT midnight: an expiry of TODAY is not overdue and IS in the rest of the month', () => {
    const overdue = bounds(overdueRecordsHref(linkedKeys('all'))!)
    expect(TODAY < (overdue.lt as string)).toBe(false)
    const rest = bounds(monthRecordsHref('2026-11', TODAY, linkedKeys('all'))!)
    expect(TODAY >= (rest.gte as string) && TODAY < (rest.lt as string)).toBe(true)
  })

  it('a renewal in review is excluded from both the month and the overdue link', () => {
    expect(bounds(monthRecordsHref('2026-12', TODAY, linkedKeys('all'))!).pendingExcluded).toBe(true)
    expect(bounds(overdueRecordsHref(linkedKeys('all'))!).pendingExcluded).toBe(true)
  })

  it('a multi-type selection reaches the records filter as exactly those documents', () => {
    const { calls } = bounds(monthRecordsHref('2026-12', TODAY, linkedKeys('clearances'))!)
    const inCall = calls.find((c) => c.fn === 'in' && c.args[0] === 'document_type_key')
    expect([...(inCall?.args[1] as string[])].sort()).toEqual(['barangay_clearance', 'nbi_clearance', 'police_clearance'])
  })

  it('month and year rollover: December ends at January 1 of the next year', () => {
    expect(bounds(monthRecordsHref('2026-12', '2026-12-05', linkedKeys('all'))!).lt).toBe('2027-01-01')
    expect(bounds(monthRecordsHref('2027-01', '2026-12-05', linkedKeys('all'))!).gte).toBe('2027-01-01')
  })
})

// The licence arm: the License count opens the Licences tab, whose params must give back the very bounds the calendar counted
// (doc201_due_by_month: a month = today..month end for the current month, month start..end otherwise; Overdue = before today).
describe('licence hrefs', () => {
  const TODAY = '2026-11-13'
  const parse = (href: string) => parseLicenceListParams(Object.fromEntries(new URLSearchParams(href.slice(1))), TODAY)

  it('a future month opens the Licences tab, leaving renewals in review out, with no rest-of-month bound', () => {
    expect(monthLicenceHref('2026-12', TODAY)).toBe('?tab=licences&month=2026-12&pending=0')
  })

  it('the CURRENT month starts today, so a licence expiring today is in the cell and the list', () => {
    expect(monthLicenceHref('2026-11', TODAY)).toBe('?tab=licences&month=2026-11&from=2026-11-13&pending=0')
  })

  it('Overdue opens the expired window', () => {
    expect(overdueLicenceHref()).toBe('?tab=licences&window=expired&pending=0')
  })

  it('round trip: each href parses to the bounds the calendar counted', () => {
    const future = parse(monthLicenceHref('2026-12', TODAY))
    expect(future).toMatchObject({ from: '2026-12-01', to: '2026-12-31', expiredOnly: false, includePending: false })
    const current = parse(monthLicenceHref('2026-11', TODAY))
    expect(current).toMatchObject({ from: TODAY, to: '2026-11-30', expiredOnly: false, includePending: false })
    const overdue = parse(overdueLicenceHref())
    expect(overdue).toMatchObject({ from: null, to: null, expiredOnly: true, includePending: false })
  })

  it('round trip: the list bounds equal the calendar month bounds (inclusive end = exclusive end - 1 day), across year rollover', () => {
    for (const [month, today] of [['2026-12', '2026-12-05'], ['2027-01', '2026-12-05'], ['2027-02', '2027-02-28']] as const) {
      const b = monthBoundsPHT(month)
      const p = parseLicenceListParams(Object.fromEntries(new URLSearchParams(monthLicenceHref(month, today).slice(1))), today)
      expect(p.to).toBe(addDaysPHT(b.to, -1))
      expect(p.from).toBe(month === today.slice(0, 7) ? today : b.from)
    }
  })

  it('a licence expiring today falls inside the current-month list bounds (the Overdue list is the RPC\'s strictly-before-today flag, with no date bounds)', () => {
    const cur = parse(monthLicenceHref('2026-11', TODAY))
    expect(TODAY >= cur.from! && TODAY <= cur.to!).toBe(true)
    expect(parse(overdueLicenceHref())).toMatchObject({ expiredOnly: true, from: null, to: null })
  })
})

// The Overview's "Expiring soon" licence count (doc201 strip: loadExpiringStrip reads employees with license_expiry_date BETWEEN today and
// today + 30, status not permanently out, and does NOT leave renewals in review out). The Licences list has the same predicate with
// pending=1 (renewals in review included) and window=7|14|30 = today..today + n, inclusive. The link must give back those very bounds.
describe('expiring-soon licence hrefs', () => {
  const TODAY = '2026-11-14'
  const parse = (href: string) => parseLicenceListParams(Object.fromEntries(new URLSearchParams(href.slice(1))), TODAY)

  it('opens the Licences tab on the window, keeping renewals in review (the strip keeps them)', () => {
    for (const w of [7, 14, 30]) expect(expiringLicenceHref(w)).toBe(`?tab=licences&window=${w}&pending=1`)
  })

  it('round trip: each href parses to today..today+n inclusive with renewals in review included', () => {
    for (const w of STRIP_WINDOWS) {
      expect(parse(expiringLicenceHref(w))).toMatchObject({ from: TODAY, to: addDaysPHT(TODAY, w), expiredOnly: false, includePending: true })
    }
  })

  it('parity at the edges: a licence is in the strip window exactly when the list bounds include its date (yesterday, today, day n, day n + 1)', () => {
    for (const w of STRIP_WINDOWS) {
      const p = parse(expiringLicenceHref(w))
      for (const offset of [-1, 0, w - 1, w, w + 1]) {
        const expiry = addDaysPHT(TODAY, offset)
        const inStrip = buildExpiringStrip([{ docKey: 'lesc', expiryDate: expiry }], TODAY)[w].total === 1
        const inList = expiry >= p.from! && expiry <= p.to!
        expect(inList, `w=${w} offset=${offset}`).toBe(inStrip)
      }
    }
  })
})
