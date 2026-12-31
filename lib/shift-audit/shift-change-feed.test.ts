import { describe, expect, it } from 'vitest'
import {
  buildShiftChangeRows,
  changerKindMatches,
  classifyChanger,
  diffShiftFields,
  fmtShiftTime,
  needsReviewKind,
  paginateFeed,
  parseShiftFeedFilters,
  resolveChangerName,
  rowNeedsReview,
  shiftFeedQuery,
  type AuditRow,
  type ChangerInfo,
  type DetachmentInfo,
  type ShiftReview,
} from './shift-change-feed'

const TODAY = '2026-10-09'
const CLIENT_A = '11111111-1111-4111-8111-111111111111'

describe('fmtShiftTime', () => {
  it('trims seconds and dashes empties', () => {
    expect(fmtShiftTime('06:00:00')).toBe('06:00')
    expect(fmtShiftTime('18:30')).toBe('18:30')
    expect(fmtShiftTime(null)).toBe('—')
    expect(fmtShiftTime('')).toBe('—')
  })
})

describe('diffShiftFields', () => {
  it('orders fields canonically and formats old → new', () => {
    const d = diffShiftFields({
      changed_fields: ['duty_ns_end', 'duty_ds_start'],
      old_row: { duty_ds_start: '06:00:00', duty_ns_end: '06:00:00' },
      new_row: { duty_ds_start: '07:00:00', duty_ns_end: null },
    })
    expect(d).toEqual([
      { field: 'duty_ds_start', label: 'Day shift start', from: '06:00', to: '07:00' },
      { field: 'duty_ns_end', label: 'Night shift end', from: '06:00', to: '—' },
    ])
  })

  it('recomputes from the rows when changed_fields is null/empty', () => {
    const d = diffShiftFields({
      changed_fields: null,
      old_row: { duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' },
      new_row: { duty_ds_start: '06:00:00', duty_ds_end: '19:00:00' },
    })
    expect(d.map((x) => x.field)).toEqual(['duty_ds_end'])
  })

  it('keeps an unknown field last under its raw name', () => {
    const d = diffShiftFields({
      changed_fields: ['mystery', 'duty_ds_end'],
      old_row: { duty_ds_end: '18:00:00', mystery: 'a' },
      new_row: { duty_ds_end: '19:00:00', mystery: 'b' },
    })
    expect(d.map((x) => x.label)).toEqual(['Day shift end', 'mystery'])
  })
})

describe('classifyChanger / changerKindMatches', () => {
  it('classifies admin tier, non-admin, system and deleted accounts', () => {
    expect(classifyChanger('u', ['sa'])).toBe('sa')
    expect(classifyChanger('u', ['sa', 'admin'])).toBe('admin')
    expect(classifyChanger('u', ['super_admin'])).toBe('admin')
    expect(classifyChanger('u', ['department_manager'])).toBe('admin')
    expect(classifyChanger('u', null)).toBe('sa')
    expect(classifyChanger('u', undefined)).toBe('unknown')
    expect(classifyChanger(null, undefined)).toBe('system')
  })

  it('"sa" means not-an-admin; "admin" is admin only; "any" is everyone', () => {
    expect(changerKindMatches('sa', 'sa')).toBe(true)
    expect(changerKindMatches('system', 'sa')).toBe(true)
    expect(changerKindMatches('unknown', 'sa')).toBe(true)
    expect(changerKindMatches('admin', 'sa')).toBe(false)
    expect(changerKindMatches('admin', 'admin')).toBe(true)
    expect(changerKindMatches('sa', 'admin')).toBe(false)
    expect(changerKindMatches('admin', 'any')).toBe(true)
  })
})

describe('resolveChangerName', () => {
  it('prefers employee, then profile, then email, then Unknown', () => {
    expect(resolveChangerName({ employeeName: 'Dela Cruz, Juan', profileName: 'Juan', email: 'j@x.ph' })).toBe('Dela Cruz, Juan')
    expect(resolveChangerName({ employeeName: ' ', profileName: 'Juan', email: 'j@x.ph' })).toBe('Juan')
    expect(resolveChangerName({ profileName: null, email: 'j@x.ph' })).toBe('j@x.ph')
    expect(resolveChangerName({})).toBe('Unknown')
  })
})

describe('parseShiftFeedFilters', () => {
  it('defaults to the last 30 PHT days, all clients, SAs, page 1', () => {
    expect(parseShiftFeedFilters({}, TODAY)).toEqual({
      from: '2026-09-09', to: TODAY, client: null, by: 'sa', review: 'needs', q: '', page: 1,
    })
  })

  it('reads valid params and rejects junk', () => {
    const f = parseShiftFeedFilters(
      { from: '2026-10-01', to: '2026-10-05', client: CLIENT_A, by: 'any', review: 'reviewed', q: '  Makati  ', page: '3' },
      TODAY,
    )
    expect(f).toEqual({
      from: '2026-10-01', to: '2026-10-05', client: CLIENT_A, by: 'any', review: 'reviewed', q: 'Makati', page: 3,
    })

    const bad = parseShiftFeedFilters(
      { from: '2026-02-31', to: 'x', client: "1' or 1=1", by: 'root', review: 'bogus', page: '-4' },
      TODAY,
    )
    expect(bad).toEqual({ from: '2026-09-09', to: TODAY, client: null, by: 'sa', review: 'needs', q: '', page: 1 })
  })

  it('falls back to defaults on an impossible month or day instead of throwing', () => {
    // new Date('2026-13-01T12:00:00Z') is an Invalid Date; toISOString() on it throws RangeError.
    for (const from of ['2026-13-01', '2026-10-00', '2026-00-15']) {
      expect(parseShiftFeedFilters({ from, to: from }, TODAY)).toMatchObject({ from: '2026-09-09', to: TODAY })
    }
  })

  it('swaps a reversed range and takes the first of repeated params', () => {
    const f = parseShiftFeedFilters({ from: '2026-10-08', to: '2026-10-01', by: ['admin', 'any'] }, TODAY)
    expect(f.from).toBe('2026-10-01')
    expect(f.to).toBe('2026-10-08')
    expect(f.by).toBe('admin')
  })

  it('shiftFeedQuery round-trips through the parser', () => {
    const f = parseShiftFeedFilters({ from: '2026-10-01', to: '2026-10-05', client: CLIENT_A, by: 'admin', q: 'abc' }, TODAY)
    const qs = Object.fromEntries(new URLSearchParams(shiftFeedQuery(f, 2)))
    expect(parseShiftFeedFilters(qs, TODAY)).toEqual({ ...f, page: 2 })
  })
})

describe('review filter', () => {
  it('shiftFeedQuery carries review and round-trips', () => {
    const f = parseShiftFeedFilters({ from: '2026-10-01', to: '2026-10-05', review: 'all' }, TODAY)
    const qs = new URLSearchParams(shiftFeedQuery(f))
    expect(qs.get('review')).toBe('all')
    expect(parseShiftFeedFilters(Object.fromEntries(qs), TODAY)).toEqual(f)
  })
  it('needsReviewKind: SA and unknown accounts only', () => {
    expect((['admin', 'sa', 'system', 'unknown'] as const).map((k) => needsReviewKind(k))).toEqual([false, true, false, true])
  })
})

describe('buildShiftChangeRows', () => {
  const det = (id: string, name: string, clientId: string | null, client: string | null): DetachmentInfo => ({
    id, name, code: `C-${name}`, clientId, clientName: client,
  })
  const detachments = new Map([
    ['d1', det('d1', 'Alpha Store', CLIENT_A, 'Client A')],
    ['d2', det('d2', 'Beta Store', '22222222-2222-4222-8222-222222222222', 'Client B')],
  ])
  const changers = new Map<string, ChangerInfo>([
    ['sa1', { name: 'Sally SA', kind: 'sa' }],
    ['ad1', { name: 'Adam Admin', kind: 'admin' }],
  ])
  const row = (id: string, detachment_id: string, changed_by: string | null): AuditRow => ({
    id, detachment_id, changed_by, changed_at: '2026-10-08T01:00:00Z',
    changed_fields: ['duty_ds_start'], old_row: { duty_ds_start: '06:00:00' }, new_row: { duty_ds_start: '07:00:00' },
  })
  const audit = [row('a', 'd1', 'sa1'), row('b', 'd2', 'ad1'), row('c', 'd1', null), row('d', 'gone', 'ghost')]
  const run = (f: { client: string | null; by: 'sa' | 'admin' | 'any'; q: string }) =>
    buildShiftChangeRows({ audit, detachments, changers, filters: f }).map((r) => r.id)

  it('default SA view hides admins, keeps system + unknown accounts', () => {
    expect(run({ client: null, by: 'sa', q: '' })).toEqual(['a', 'c', 'd'])
  })
  it('admin and anyone views', () => {
    expect(run({ client: null, by: 'admin', q: '' })).toEqual(['b'])
    expect(run({ client: null, by: 'any', q: '' })).toEqual(['a', 'b', 'c', 'd'])
  })
  it('client filter drops other clients and orphaned detachments', () => {
    expect(run({ client: CLIENT_A, by: 'any', q: '' })).toEqual(['a', 'c'])
  })
  it('text search matches name or code, case-insensitively', () => {
    expect(run({ client: null, by: 'any', q: 'beta' })).toEqual(['b'])
    expect(run({ client: null, by: 'any', q: 'c-alpha' })).toEqual(['a', 'c'])
  })
  it('labels a missing detachment / changer honestly', () => {
    const [r] = buildShiftChangeRows({ audit: [row('d', 'gone', 'ghost')], detachments, changers, filters: { client: null, by: 'any', q: '' } })
    expect(r.detachmentName).toBe('Deleted detachment')
    expect(r.detachmentFound).toBe(false)
    expect(r.changer).toEqual({ name: 'Unknown', kind: 'unknown' })
    expect(r.changes[0]).toMatchObject({ from: '06:00', to: '07:00' })
  })
})

describe('buildShiftChangeRows - review', () => {
  const det = (id: string): DetachmentInfo => ({ id, name: `Det ${id}`, code: `C-${id}`, clientId: CLIENT_A, clientName: 'Client A' })
  const detachments = new Map([['d1', det('d1')]])
  const changers = new Map<string, ChangerInfo>([
    ['sa1', { name: 'Sally SA', kind: 'sa' }],
    ['ad1', { name: 'Adam Admin', kind: 'admin' }],
  ])
  const row = (id: string, by: string | null): AuditRow => ({
    id, detachment_id: 'd1', changed_by: by, changed_at: '2026-10-08T01:00:00Z',
    changed_fields: ['duty_ds_start'], old_row: { duty_ds_start: '06:00:00' }, new_row: { duty_ds_start: '07:00:00' },
  })
  const audit = [row('a', 'sa1'), row('b', 'sa1'), row('c', 'ad1'), row('d', null), row('e', 'ghost')]
  const reviewed: ShiftReview = { reviewedAt: '2026-10-09T02:00:00.123456+00:00', reviewedBy: 'ad1', reviewerName: 'Adam Admin' }
  // 'f' is reviewed by an account that was deleted afterwards (reviewed_by set null by the FK)
  const formerReviewer: ShiftReview = { reviewedAt: '2026-10-09T03:00:00+00:00', reviewedBy: null, reviewerName: 'a former user' }
  const reviews = new Map([['b', reviewed], ['c', reviewed]])
  const run = (review: 'needs' | 'reviewed' | 'all') =>
    buildShiftChangeRows({ audit, detachments, changers, reviews, filters: { client: null, by: 'any', q: '', review } }).map((r) => r.id)

  it('needs = SA / unknown changes with no review (admin and system never need one)', () => {
    expect(run('needs')).toEqual(['a', 'e'])
  })
  it('reviewed = rows with a review, whoever changed them', () => {
    expect(run('reviewed')).toEqual(['b', 'c'])
  })
  it('all keeps everything and attaches review / reviewable / detachmentCode', () => {
    const rows = buildShiftChangeRows({ audit, detachments, changers, reviews, filters: { client: null, by: 'any', q: '' } })
    expect(rows.map((r) => r.id)).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(rows[1]).toMatchObject({ reviewable: true, review: reviewed, detachmentCode: 'C-d1' })
    expect(rows[1].newTimes).toEqual({ duty_ds_start: '07:00:00' }) // the page measures the new window from these
    expect(rows[3]).toMatchObject({ reviewable: false, review: null })
    expect(rowNeedsReview(rows[0])).toBe(true)
    expect(rowNeedsReview(rows[1])).toBe(false)
  })
  it('an unknown-account change counts as needs-review, shows Unknown and can be marked', () => {
    const [r] = buildShiftChangeRows({ audit: [row('e', 'ghost')], detachments, changers, reviews, filters: { client: null, by: 'any', q: '', review: 'needs' } })
    expect(r.changer).toEqual({ name: 'Unknown', kind: 'unknown' })
    expect(r.reviewable).toBe(true)
    expect(rowNeedsReview(r)).toBe(true)
  })
  it('a review whose reviewer was deleted still counts as reviewed (null reviewer is not "not reviewed")', () => {
    const rows = buildShiftChangeRows({
      audit: [row('f', 'sa1')], detachments, changers, reviews: new Map([['f', formerReviewer]]),
      filters: { client: null, by: 'any', q: '', review: 'reviewed' },
    })
    expect(rows.map((r) => r.id)).toEqual(['f'])
    expect(rows[0].review).toEqual(formerReviewer)
    expect(rowNeedsReview(rows[0])).toBe(false)
    expect(buildShiftChangeRows({
      audit: [row('f', 'sa1')], detachments, changers, reviews: new Map([['f', formerReviewer]]),
      filters: { client: null, by: 'any', q: '', review: 'needs' },
    })).toEqual([])
  })
})

describe('paginateFeed', () => {
  const rows = Array.from({ length: 120 }, (_, i) => i)
  it('slices pages and clamps out-of-range', () => {
    expect(paginateFeed(rows, 1).rows).toHaveLength(50)
    expect(paginateFeed(rows, 3)).toMatchObject({ page: 3, totalPages: 3, total: 120 })
    expect(paginateFeed(rows, 3).rows).toHaveLength(20)
    expect(paginateFeed(rows, 99).page).toBe(3)
    expect(paginateFeed([], 1)).toEqual({ rows: [], page: 1, totalPages: 1, total: 0 })
  })
  it('never repeats or drops a row across pages', () => {
    const all = [1, 2, 3].flatMap((p) => paginateFeed(rows, p).rows)
    expect(all).toEqual(rows)
  })
})
