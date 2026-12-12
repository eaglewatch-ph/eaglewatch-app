// lib/post-proposals/posts-vs-idof-filter.test.ts
import { describe, expect, it } from 'vitest'
import { bucketCounts, filterSites, paginate, type SiteFilters } from './posts-vs-idof-filter'
import type { SiteRow } from './posts-vs-idof'

const emptyCmp = { cells: [], mismatch: false, summary: { DS: '✓', NS: '✓' } } as SiteRow['cmp']

function row(o: Partial<SiteRow> & { id: string }): SiteRow {
  return {
    id: o.id, name: o.name ?? o.id, client: o.client ?? null, darEnabled: o.darEnabled ?? false,
    bucket: o.bucket ?? 'matches', cmp: o.cmp ?? emptyCmp, openProposal: o.openProposal ?? null,
    temporaryPosts: o.temporaryPosts ?? 0,
    idofInForce: o.idofInForce ?? false, hasInactivePostsOnly: o.hasInactivePostsOnly ?? false,
  }
}

const rows: SiteRow[] = [
  row({ id: '1', name: 'Alpha Site', client: 'Acme', darEnabled: true, bucket: 'mismatch' }),
  row({ id: '2', name: 'Bravo Site', client: 'Acme', darEnabled: false, bucket: 'matches' }),
  row({ id: '3', name: 'Charlie Site', client: 'Other Co', darEnabled: true, bucket: 'not_set_up' }),
  row({ id: '4', name: 'Delta Site', client: null, darEnabled: false, bucket: 'no_idof' }),
]

describe('filterSites', () => {
  it('returns everything when no filters are set', () => {
    expect(filterSites(rows, {})).toHaveLength(4)
  })
  it('filters by bucket', () => {
    expect(filterSites(rows, { bucket: 'mismatch' }).map((r) => r.id)).toEqual(['1'])
  })
  it('filters by client (exact match)', () => {
    expect(filterSites(rows, { client: 'Acme' }).map((r) => r.id)).toEqual(['1', '2'])
  })
  it('filters by dar=yes / dar=no', () => {
    expect(filterSites(rows, { dar: 'yes' }).map((r) => r.id)).toEqual(['1', '3'])
    expect(filterSites(rows, { dar: 'no' }).map((r) => r.id)).toEqual(['2', '4'])
  })
  it('dar=all is a no-op', () => {
    expect(filterSites(rows, { dar: 'all' })).toHaveLength(4)
  })
  it('filters by free-text search over name and client, case-insensitively', () => {
    expect(filterSites(rows, { q: 'bravo' }).map((r) => r.id)).toEqual(['2'])
    expect(filterSites(rows, { q: 'ACME' }).map((r) => r.id)).toEqual(['1', '2'])
    expect(filterSites(rows, { q: '  charlie  ' }).map((r) => r.id)).toEqual(['3'])
  })
  it('a null client never matches a client-name search', () => {
    expect(filterSites(rows, { q: 'delta' }).map((r) => r.id)).toEqual(['4'])
  })
  it('combines filters with AND', () => {
    const filters: SiteFilters = { client: 'Acme', dar: 'yes' }
    expect(filterSites(rows, filters).map((r) => r.id)).toEqual(['1'])
  })
})

describe('bucketCounts', () => {
  it('counts every bucket, including zero for one never seen', () => {
    const noNoIdof = rows.filter((r) => r.bucket !== 'no_idof')
    expect(bucketCounts(noNoIdof)).toEqual({ mismatch: 1, matches: 1, not_set_up: 1, no_idof: 0 })
  })
  it('counts the full fixture', () => {
    expect(bucketCounts(rows)).toEqual({ mismatch: 1, matches: 1, not_set_up: 1, no_idof: 1 })
  })
})

describe('paginate', () => {
  const many = Array.from({ length: 60 }, (_, i) => row({ id: String(i) }))
  it('slices by page/perPage', () => {
    const p1 = paginate(many, 1, 25)
    expect(p1.rows).toHaveLength(25)
    expect(p1.rows[0].id).toBe('0')
    expect(p1.totalPages).toBe(3)
    expect(p1.total).toBe(60)
    const p3 = paginate(many, 3, 25)
    expect(p3.rows).toHaveLength(10)
  })
  it('clamps an out-of-range page to the last page', () => {
    const p = paginate(many, 99, 25)
    expect(p.page).toBe(3)
    expect(p.rows).toHaveLength(10)
  })
  it('clamps page 0 / negative to page 1', () => {
    expect(paginate(many, 0, 25).page).toBe(1)
    expect(paginate(many, -5, 25).page).toBe(1)
  })
  it('an empty row set is one empty page, not zero pages', () => {
    const p = paginate([], 1, 25)
    expect(p.totalPages).toBe(1)
    expect(p.rows).toEqual([])
  })
})
