import { describe, expect, it } from 'vitest'
import type { ExpiredHistoryData } from '@/lib/doc201/expired-history'
import { DOC201_GRID_KEYS, DOC201_LESC_KEY } from '@/lib/doc201/expiry'
import type { ExpiringStrip } from '@/lib/doc201/strip'
import { expiringLicenceHref, linkedKeys, overdueLicenceHref, overdueRecordsHref } from './due-by-month-links'
import {
  HARD_COPIES_PAST_DUE_HREF, HEADLINE_UNAVAILABLE, detachmentsTile, expiredTile, expiringTile, hardCopiesTile, monthEndOf, monthYearLabel, navCount,
} from './headline-tiles'
import type { HardCopyDetachmentRow } from './hard-copy-card'
import type { RankedByDetachment, RankedDetachmentRow } from './queries'

const EF = '/dashboard/admin/deployment/expiring-files'
const EXPIRED_HREF = `?tab=records&window=expired&docs=${DOC201_GRID_KEYS.filter((k) => k !== DOC201_LESC_KEY).join(',')}&pending=0`

const history = (months: string[], totals: number[]): ExpiredHistoryData => ({ months, rows: [], totals, frozenMonths: {}, detailMonths: {} })
const ranked = (...rows: Array<[string, number]>) => ({
  ok: true as const,
  rows: rows.map(([name, n], i): RankedDetachmentRow => ({
    detachmentId: `d${i}`, detachmentName: name, expiredDocs: n, guardsAffected: n, worstDaysOverdue: 1, perType: {},
  })),
})
const strip = (total30: number): ExpiringStrip => ({ 7: { total: 1, byType: {} }, 14: { total: 2, byType: {} }, 30: { total: total30, byType: {} } })
const card = (...rows: Array<[number, number]>): HardCopyDetachmentRow[] => rows.map(([hardMissing, overdue], i) => ({
  detachmentId: `d${i}`, detachmentName: `D${i}`, hardMissing, promised: 0, overdue, withSupervisor: 0,
}))

describe('month helpers', () => {
  it('finds the last day of a month, across a year end and in a leap year', () => {
    expect(monthEndOf('2026-10')).toBe('2026-10-31')
    expect(monthEndOf('2026-12')).toBe('2026-12-31')
    expect(monthEndOf('2028-02')).toBe('2028-02-29')
    expect(monthEndOf('2026-02')).toBe('2026-02-28')
  })
  it('writes a month from a fixed table', () => {
    expect(monthYearLabel('2026-12')).toBe('Dec 2026')
  })
})

describe('tile a — Expired documents now', () => {
  it('also says how many guards hold those documents (the By detachment read, Unassigned included); a failed read drops the count, never "0 guards"', () => {
    const h = history(['2026-10', '2026-11'], [10, 12])
    const rows = ranked(['Alpha', 5], ['Unassigned', 0])
    rows.rows[0].guardsAffected = 3
    rows.rows[1].detachmentId = null
    rows.rows[1].guardsAffected = 1
    expect(expiredTile(h, null, rows).unit).toBe('documents · 4 guards')
    expect(expiredTile(h, null, ranked(['Alpha', 1])).unit).toBe('documents · 1 guard')
    expect(expiredTile(h, null, { ok: false }).unit).toBe('documents')
    expect(expiredTile(h, null, null).unit).toBe('documents')
  })
  it('shows today\'s total and the change since the previous month-end, linking to the expired records', () => {
    const t = expiredTile(history(['2026-09', '2026-10', '2026-11'], [100, 4200, 4212]), null)
    expect(t).toMatchObject({ label: 'Expired documents now', href: EXPIRED_HREF, value: '4,212', unit: 'documents', detail: '+12 since Oct 31', detailTone: 'worse' })
  })
  it('R1-B2: opens the records the number counts: expired before today, renewals in review left out, the record documents only (the calendar\'s Overdue link)', () => {
    const { href } = expiredTile(history(['2026-10', '2026-11'], [10, 12]), null)
    const q = new URLSearchParams(href.replace(/^\?/, ''))
    expect(q.get('window')).toBe('expired')
    expect(q.get('pending')).toBe('0')
    expect(q.get('docs')?.split(',')).toEqual(DOC201_GRID_KEYS.filter((k) => k !== DOC201_LESC_KEY))
    expect(href).toBe(overdueRecordsHref(linkedKeys('all')))
  })
  it('R1-B2: says how many records it opens when the figure counts licences the records list cannot show; no note when it does not', () => {
    const withLicences = { months: ['2026-10', '2026-11'], totals: [10, 12], frozenMonths: {}, detailMonths: {}, rows: [
      { docKey: 'nbi_clearance', counts: [6, 9] }, { docKey: DOC201_LESC_KEY, counts: [4, 3] },
    ] } as unknown as ExpiredHistoryData
    expect(expiredTile(withLicences, null)).toMatchObject({
      value: '12', linkNote: 'opens 9 (documents only)',
      licenceLink: { href: overdueLicenceHref(), label: 'Licence: 3 →', ariaLabel: 'Licence: 3 guards with an expired licence, open the Licences list' },
    })
    const noLicences = { ...withLicences, rows: [{ docKey: 'nbi_clearance', counts: [10, 12] }, { docKey: DOC201_LESC_KEY, counts: [0, 0] }] } as unknown as ExpiredHistoryData
    expect(expiredTile(noLicences, null)).toMatchObject({ linkNote: null, licenceLink: null })
    expect(expiredTile(null, null)).toMatchObject({ linkNote: null, licenceLink: null })
  })
  it('a falling backlog reads as better, with a real minus', () => {
    const t = expiredTile(history(['2026-10', '2026-11'], [4200, 4190]), null)
    expect(t.detail).toBe('−10 since Oct 31')
    expect(t.detailTone).toBe('better')
  })
  it('no change is said plainly', () => {
    expect(expiredTile(history(['2026-10', '2026-11'], [50, 50]), null).detail).toBe('No change since Oct 31')
  })
  it('with no previous month there is a number and no change line', () => {
    const t = expiredTile(history(['2026-11'], [77]), null)
    expect(t.value).toBe('77')
    expect(t.detail).toBeNull()
  })
  it('a real zero is "0", not unavailable', () => {
    expect(expiredTile(history(['2026-10', '2026-11'], [3, 0]), null)).toMatchObject({ value: '0', detail: '−3 since Oct 31' })
  })
  it('shows the backlog target only when one is set', () => {
    const h = history(['2026-10', '2026-11'], [10, 12])
    expect(expiredTile(h, null).note).toBeNull()
    expect(expiredTile(h, { kind: 'backlog', value: 5000, month: '2026-12' }).note).toBe('Target 5,000 by Dec 2026')
  })
  it('a failed read (null) or an empty axis is unavailable, never 0', () => {
    for (const t of [expiredTile(null, null), expiredTile(history([], []), null)]) {
      expect(t.value).toBeNull()
      expect(t.detail).toBeNull()
      expect(t.note).toBeNull()
    }
    expect(HEADLINE_UNAVAILABLE).toBe('unavailable')
  })
  it('an unavailable tile still carries no target or change, even when a target exists', () => {
    expect(expiredTile(null, { kind: 'backlog', value: 5, month: '2026-12' }).note).toBeNull()
  })
})

describe('tile b — Detachments with expired', () => {
  it('counts detachments with expired documents, names the worst and offers the all-detachments pack', () => {
    const t = detachmentsTile(ranked(['Alpha', 30], ['Bravo', 42], ['Charlie', 9], ['Quiet', 0]))
    expect(t).toMatchObject({ label: 'Detachments with expired', href: '#by-detachment', value: '3', unit: 'detachments', detail: 'Worst: Bravo (42 documents)' })
    expect(t.pack).toEqual({ label: 'Print pack', href: `${EF}/print-pack/pdf` })
  })
  it('a tie keeps the first (the RPC\'s order)', () => {
    expect(detachmentsTile(ranked(['First', 5], ['Second', 5])).detail).toBe('Worst: First (5 documents)')
  })
  it('R1-B4: the "Unassigned" row (no detachment) is not a detachment: not counted, never the worst site, but the pack is still offered; the nav badge agrees', () => {
    const unassignedBiggest: RankedByDetachment = { ok: true, rows: [
      { detachmentId: null, detachmentName: 'Unassigned', expiredDocs: 90, guardsAffected: 50, worstDaysOverdue: 3, perType: {} },
      { detachmentId: 'a', detachmentName: 'Alpha', expiredDocs: 7, guardsAffected: 3, worstDaysOverdue: 3, perType: {} },
      { detachmentId: 'b', detachmentName: 'Bravo', expiredDocs: 0, guardsAffected: 0, worstDaysOverdue: 0, perType: {} },
    ] }
    const t = detachmentsTile(unassignedBiggest)
    expect(t.value).toBe('1')
    expect(t.detail).toBe('Worst: Alpha (7 documents)')
    expect(t.pack).not.toBeNull()
    expect(navCount(t)).toBe('1')
    const onlyUnassigned = detachmentsTile({ ok: true, rows: [unassignedBiggest.rows[0]] })
    expect(onlyUnassigned.value).toBe('0')
    expect(onlyUnassigned.detail).toBeNull()
    expect(onlyUnassigned.pack).toEqual({ label: 'Print pack', href: `${EF}/print-pack/pdf` })
    expect(navCount(onlyUnassigned)).toBe('0')
  })
  it('a REAL empty league table is 0 detachments with no worst site and no pack', () => {
    const t = detachmentsTile(ranked())
    expect(t.value).toBe('0')
    expect(t.detail).toBeNull()
    expect(t.pack).toBeNull()
  })
  it('{ ok: false } and a thrown read (null) are unavailable, never 0, and offer no pack', () => {
    for (const t of [detachmentsTile({ ok: false }), detachmentsTile(null)]) {
      expect(t.value).toBeNull()
      expect(t.detail).toBeNull()
      expect(t.pack).toBeNull()
    }
  })
})

describe('tile c — Expiring in 30 days', () => {
  it('shows the 30-day total of the strip and links to that window', () => {
    expect(expiringTile(strip(321))).toMatchObject({ label: 'Expiring in 30 days', href: `?tab=records&window=30&docs=${DOC201_GRID_KEYS.filter((k) => k !== DOC201_LESC_KEY).join(',')}`, value: '321', unit: 'documents' })
  })
  it('R1-B2: says how many records it opens when the 30-day figure includes licences (employee-record dates); no note without them', () => {
    const s = strip(321)
    s[30].byType = { nbi_clearance: 300, [DOC201_LESC_KEY]: 21 }
    expect(expiringTile(s)).toMatchObject({
      value: '321', linkNote: 'opens 300 (documents only)',
      licenceLink: { href: expiringLicenceHref(30), label: 'Licence: 21 →', ariaLabel: 'Licence: 21 guards due within 30 days, open the Licences list' },
    })
    expect(expiringTile(strip(5))).toMatchObject({ linkNote: null, licenceLink: null })
  })
  it('a real zero is 0; a failed read is unavailable', () => {
    expect(expiringTile(strip(0)).value).toBe('0')
    expect(expiringTile(null).value).toBeNull()
  })
})

describe('tile d — Hard copies owed', () => {
  it('sums the documents owed and says how many are past their due date, linking to that view', () => {
    const t = hardCopiesTile(card([10, 2], [5, 1]), 3)
    expect(t).toMatchObject({ label: 'Hard copies owed', href: HARD_COPIES_PAST_DUE_HREF, value: '15', unit: 'documents', detail: '3 past due date', detailTone: 'worse' })
    expect(HARD_COPIES_PAST_DUE_HREF).toBe(`${EF}?tab=overview&copyview=overdue#hard-copies`)
  })
  it('R1-B3: the past-due figure is the Past due date list\'s own count (both lanes), not the card\'s current-lane overdue column', () => {
    // The card says 0 overdue (current lane); the list also holds 4 pending-renewal rows: the tile shows the list's 4.
    expect(hardCopiesTile(card([10, 0]), 4)).toMatchObject({ value: '10', detail: '4 past due date', detailTone: 'worse' })
  })
  it('R1-B3: a failed past-due read says "unavailable" on that line, never 0, and keeps the owed figure', () => {
    const t = hardCopiesTile(card([10, 2]), null)
    expect(t.value).toBe('10')
    expect(t.detail).toBe('Past due date: unavailable')
    expect(t.detail).not.toMatch(/\b0\b/)
    expect(t.detailTone).toBe('neutral')
  })
  it('R1-B1/F2: the tile applies its href on top of the current URL (keepParams), so scope and selection survive a same-page click', () => {
    expect(hardCopiesTile(card([1, 1]), 1).keepParams).toBe(true)
    expect(hardCopiesTile(null, null).keepParams).toBe(true)
    expect(expiredTile(null, null).keepParams).toBe(false)
  })
  it('nothing outstanding is a real 0 / 0 (the card drops sites that owe nothing)', () => {
    expect(hardCopiesTile([], 0)).toMatchObject({ value: '0', detail: '0 past due date', detailTone: 'neutral' })
  })
  it('never says "promise", and a failed read is unavailable', () => {
    expect(hardCopiesTile(card([1, 1]), 1).detail).not.toMatch(/promise/i)
    const t = hardCopiesTile(null, null)
    expect(t.value).toBeNull()
    expect(t.detail).toBeNull()
  })
})

describe('jump-nav counts', () => {
  it('are the tile figure, and absent (null) when the read failed', () => {
    expect(navCount(expiredTile(history(['2026-11'], [8]), null))).toBe('8')
    expect(navCount(detachmentsTile({ ok: false }))).toBeNull()
  })
})
