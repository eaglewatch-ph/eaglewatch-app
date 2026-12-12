// lib/post-proposals/posts-vs-idof.test.ts
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { bucketFor, loadPostsVsIdof } from './posts-vs-idof'
import { comparePostsToIdof } from './compare'
import { livePost, idofLine } from './test-fixtures'

const TODAY = '2026-09-24' // a Thursday — same anchor as compare.test.ts / match-state.test.ts

vi.mock('server-only', () => ({}))

describe('bucketFor', () => {
  it('not_set_up — no active permanent post exists', () => {
    const live = [livePost({ post_code: 'DS-1', post_type: 'temporary', is_active: true })]
    const idofs = [idofLine({ ds: 5 })]
    const cmp = comparePostsToIdof(live, idofs, TODAY)
    expect(bucketFor(live, idofs, cmp, TODAY)).toBe('not_set_up')
  })

  it('not_set_up — the only permanent post is inactive', () => {
    const live = [livePost({ post_code: 'DS-1', post_type: 'permanent', is_active: false })]
    const idofs = [idofLine({ ds: 1 })]
    const cmp = comparePostsToIdof(live, idofs, TODAY)
    expect(bucketFor(live, idofs, cmp, TODAY)).toBe('not_set_up')
  })

  it('no_idof — permanent posts exist but the only IDOF line has expired', () => {
    const live = [livePost({ post_code: 'DS-1', post_type: 'permanent', is_active: true })]
    const idofs = [idofLine({ ds: 1, start: '2026-01-01', end: '2026-01-31' })]
    const cmp = comparePostsToIdof(live, idofs, TODAY)
    expect(bucketFor(live, idofs, cmp, TODAY)).toBe('no_idof')
  })

  it('no_idof — no IDOF rows at all', () => {
    const live = [livePost({ post_code: 'DS-1', post_type: 'permanent', is_active: true })]
    const cmp = comparePostsToIdof(live, [], TODAY)
    expect(bucketFor(live, [], cmp, TODAY)).toBe('no_idof')
  })

  it('mismatch — permanent IDOF in force, posts vs authorized disagree', () => {
    const live = [livePost({ post_code: 'DS-1', post_type: 'permanent', is_active: true, shift_filter: 'DS' })]
    const idofs = [idofLine({ ds: 3 })] // 3 authorized, only 1 post
    const cmp = comparePostsToIdof(live, idofs, TODAY)
    expect(cmp.mismatch).toBe(true)
    expect(bucketFor(live, idofs, cmp, TODAY)).toBe('mismatch')
  })

  it('matches — permanent IDOF in force, posts equal authorized on every cell', () => {
    const live = ['DS-1'].map((code) => livePost({ post_code: code, post_type: 'permanent', is_active: true, shift_filter: 'DS' }))
    const idofs = [idofLine({ ds: 1 })]
    const cmp = comparePostsToIdof(live, idofs, TODAY)
    expect(cmp.mismatch).toBe(false)
    expect(bucketFor(live, idofs, cmp, TODAY)).toBe('matches')
  })
})

// ---------------------------------------------------------------------------
// loadPostsVsIdof — admin client, four fetchAllRows reads grouped by
// detachment_id. Mocks fetchAllRows with a fixed call-order queue: the loader
// calls it via Promise.all([...]) with a literal array, so the four builder
// functions are invoked synchronously in source order before any promise
// resolves — mockResolvedValueOnce chaining is safe to rely on for ordering.
// ---------------------------------------------------------------------------

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: () => ({}) }) }))
const fetchAllRowsMock = vi.fn()
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: (...args: unknown[]) => fetchAllRowsMock(...args) }))

beforeEach(() => {
  fetchAllRowsMock.mockReset()
})

describe('loadPostsVsIdof', () => {
  it('groups posts/IDOF/proposals by detachment_id and computes one SiteRow per active detachment', async () => {
    fetchAllRowsMock
      .mockResolvedValueOnce([
        { id: 'site-a', name: 'Site A', is_dar_enabled: true, clients: { name: 'Client A' } },
        { id: 'site-b', name: 'Site B', is_dar_enabled: false, clients: null },
      ])
      .mockResolvedValueOnce([
        { detachment_id: 'site-a', ...livePost({ post_code: 'DS-1', post_type: 'permanent', is_active: true, shift_filter: 'DS' }) },
        { detachment_id: 'site-a', ...livePost({ post_code: 'TMP-1', post_type: 'temporary', is_active: true, shift_filter: 'DS' }) },
        // site-b has no posts at all.
      ])
      .mockResolvedValueOnce([{ ...idofLine({ ds: 1 }), detachment_id: 'site-a' }])
      .mockResolvedValueOnce([{ id: 'p1', detachment_id: 'site-a', status: 'draft' }])

    const rows = await loadPostsVsIdof(TODAY)

    expect(rows).toHaveLength(2)
    const a = rows.find((r) => r.id === 'site-a')!
    const b = rows.find((r) => r.id === 'site-b')!

    expect(a.client).toBe('Client A')
    expect(a.darEnabled).toBe(true)
    expect(a.bucket).toBe('matches')
    expect(a.openProposal).toBe('draft')
    expect(a.temporaryPosts).toBe(1)
    expect(a.idofInForce).toBe(true)
    expect(a.hasInactivePostsOnly).toBe(false)

    expect(b.client).toBeNull()
    expect(b.darEnabled).toBe(false)
    expect(b.bucket).toBe('not_set_up')
    expect(b.openProposal).toBeNull()
    expect(b.temporaryPosts).toBe(0)
    expect(b.idofInForce).toBe(false)
    expect(b.hasInactivePostsOnly).toBe(false) // site-b has no posts at all, not "all inactive"
  })

  it('exposes idofInForce/hasInactivePostsOnly independent of bucket — a not_set_up site whose only post is inactive, with an IDOF in force', async () => {
    fetchAllRowsMock
      .mockResolvedValueOnce([{ id: 'site-c', name: 'Site C', is_dar_enabled: false, clients: null }])
      .mockResolvedValueOnce([
        { detachment_id: 'site-c', ...livePost({ post_code: 'DS-1', post_type: 'permanent', is_active: false }) },
      ])
      .mockResolvedValueOnce([{ ...idofLine({ ds: 1 }), detachment_id: 'site-c' }])
      .mockResolvedValueOnce([])

    const rows = await loadPostsVsIdof(TODAY)
    const c = rows.find((r) => r.id === 'site-c')!
    expect(c.bucket).toBe('not_set_up')
    expect(c.hasInactivePostsOnly).toBe(true)
    expect(c.idofInForce).toBe(true)
  })

  it('surfaces a read error by rejecting rather than returning a short/empty list', async () => {
    fetchAllRowsMock
      .mockResolvedValueOnce([{ id: 'site-a', name: 'Site A', is_dar_enabled: true, clients: null }])
      .mockRejectedValueOnce(new Error('detachment_posts unavailable'))
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])

    await expect(loadPostsVsIdof(TODAY)).rejects.toThrow('detachment_posts unavailable')
  })
})
