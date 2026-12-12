import { describe, it, expect } from 'vitest'
import { buildNotFiledDigest, type NotFiledDigestRow } from './not-filed-digest'
import { adminNotificationHref } from '@/lib/notifications/admin-notification-href'

const WD = '2026-10-12'
const row = (over: Partial<NotFiledDigestRow>): NotFiledDigestRow => ({
  detachment_id: 'd-' + (over.detachment_name ?? 'x'),
  detachment_name: 'X',
  category: 'filed',
  deadline_at: '2026-10-13T02:00:00Z',
  last_filed_date: null,
  days_without: null,
  never_filed: false,
  ...over,
})

describe('buildNotFiledDigest', () => {
  it('missed sites: plural title, days without a DAR, never filed', () => {
    const r = buildNotFiledDigest([
      row({ detachment_name: 'Inoza Tower', category: 'missed', last_filed_date: '2026-10-01', days_without: 11 }),
      row({ detachment_name: 'Store 126', category: 'missed', last_filed_date: null, days_without: null, never_filed: true }),
    ], WD)
    expect(r.fire).toBe(true)
    expect(r.title).toBe('DAR not filed for Oct 12 — 2 sites')
    expect(r.body).toBe('Inoza Tower — 11 days without a DAR\nStore 126 — never filed')
    expect(r.payload.missed).toEqual([
      { detachment_id: 'd-Inoza Tower', name: 'Inoza Tower', days_without: 11, ever_filed: true },
      { detachment_id: 'd-Store 126', name: 'Store 126', days_without: null, ever_filed: false },
    ])
  })
  it('singular site and singular day (filed the day before = 1 day)', () => {
    const r = buildNotFiledDigest([row({ detachment_name: 'A', category: 'missed', last_filed_date: '2026-10-11', days_without: 1 })], WD)
    expect(r.title).toBe('DAR not filed for Oct 12 — 1 site')
    expect(r.body).toBe('A — 1 day without a DAR')
  })
  it('uses days_without from the row, not a date difference', () => {
    const r = buildNotFiledDigest([
      row({ detachment_name: 'A', category: 'missed', last_filed_date: '2026-10-11', days_without: 4 }),
    ], WD)
    expect(r.body).toBe('A — 4 days without a DAR')
    expect(r.payload.missed).toEqual([{ detachment_id: 'd-A', name: 'A', days_without: 4, ever_filed: true }])
  })
  it('never filed with a count: "never filed · N days"; singular "1 day"', () => {
    const r = buildNotFiledDigest([
      row({ detachment_name: 'A', category: 'missed', days_without: 3, never_filed: true }),
      row({ detachment_name: 'B', category: 'missed', days_without: 1, never_filed: true }),
    ], WD)
    expect(r.body).toBe('A — never filed · 3 days\nB — never filed · 1 day')
    expect(r.payload.missed).toEqual([
      { detachment_id: 'd-A', name: 'A', days_without: 3, ever_filed: false },
      { detachment_id: 'd-B', name: 'B', days_without: 1, ever_filed: false },
    ])
  })
  it('never filed with no count (legacy site, no enable date): plain "never filed"', () => {
    const r = buildNotFiledDigest([
      row({ detachment_name: 'A', category: 'missed', days_without: null, never_filed: true }),
    ], WD)
    expect(r.body).toBe('A — never filed')
    expect(r.payload.missed[0]).toMatchObject({ days_without: null, ever_filed: false })
  })
  it('defensive fallback (never_filed false but no count; unreachable per the SQL): "without a DAR", no number', () => {
    const r = buildNotFiledDigest([
      row({ detachment_name: 'A', category: 'missed', last_filed_date: '2026-10-01', days_without: null, never_filed: false }),
    ], WD)
    expect(r.body).toBe('A — without a DAR')
    expect(r.payload.missed[0]).toMatchObject({ days_without: null, ever_filed: true })
  })
  it('cannot_file-only: its own title, no missed entries', () => {
    const r = buildNotFiledDigest([
      row({ detachment_name: 'A', category: 'cannot_file' }),
      row({ detachment_name: 'B', category: 'cannot_file' }),
    ], WD)
    expect(r.fire).toBe(true)
    expect(r.title).toBe("DAR can't be filed at 2 sites (no active posts)")
    expect(r.body).toBe("Can't file (no active posts): A, B")
    expect(r.payload.missed).toEqual([])
    expect(r.payload.cannot_file).toEqual([
      { detachment_id: 'd-A', name: 'A' }, { detachment_id: 'd-B', name: 'B' },
    ])
  })
  it('cannot_file singular title', () => {
    const r = buildNotFiledDigest([row({ detachment_name: 'A', category: 'cannot_file' })], WD)
    expect(r.title).toBe("DAR can't be filed at 1 site (no active posts)")
  })
  it('missed + cannot_file + not_yet_due lines, in that order', () => {
    const r = buildNotFiledDigest([
      row({ detachment_name: 'M', category: 'missed', last_filed_date: '2026-10-10', days_without: 2 }),
      row({ detachment_name: 'C', category: 'cannot_file' }),
      row({ detachment_name: 'N1', category: 'not_yet_due' }),
      row({ detachment_name: 'N2', category: 'not_yet_due' }),
    ], WD)
    expect(r.body).toBe(
      "M — 2 days without a DAR\nCan't file (no active posts): C\nNot yet due: N1, N2",
    )
    expect(r.payload.not_yet_due).toEqual([
      { detachment_id: 'd-N1', name: 'N1' }, { detachment_id: 'd-N2', name: 'N2' },
    ])
  })
  it('nothing missed / cannot_file ⇒ fire false (filed + not_yet_due only)', () => {
    const r = buildNotFiledDigest([
      row({ detachment_name: 'F', category: 'filed', last_filed_date: WD }),
      row({ detachment_name: 'N', category: 'not_yet_due' }),
    ], WD)
    expect(r.fire).toBe(false)
  })
  it('empty rows ⇒ fire false', () => {
    expect(buildNotFiledDigest([], WD).fire).toBe(false)
  })
  it('filed rows never appear in body or payload', () => {
    const r = buildNotFiledDigest([
      row({ detachment_name: 'Filed Site', category: 'filed', last_filed_date: WD }),
      row({ detachment_name: 'M', category: 'missed' }),
    ], WD)
    expect(r.body).not.toContain('Filed Site')
    expect(JSON.stringify(r.payload)).not.toContain('Filed Site')
  })
  it('payload carries work_date and the DAR deep link', () => {
    const r = buildNotFiledDigest([row({ category: 'missed' })], WD)
    expect(r.payload.work_date).toBe(WD)
    expect(r.payload.dar_url).toBe('/dashboard/admin/manhour/dar?date=2026-10-12')
  })
  it('adminNotificationHref honours payload.dar_url for the digest kind', () => {
    const r = buildNotFiledDigest([row({ category: 'missed' })], WD)
    expect(adminNotificationHref('dar.not_filed_digest', 'DAR & Coverage', r.payload))
      .toBe('/dashboard/admin/manhour/dar?date=2026-10-12')
  })
})
