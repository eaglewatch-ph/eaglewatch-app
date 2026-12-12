// lib/post-proposals/match-state.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createClient } from '@/lib/supabase/server'
import { loadIdofMatchState, buildIdofMatchState } from './match-state'
import { livePost, idofLine } from './test-fixtures'

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))

const TODAY = '2026-09-24' // a Thursday — same anchor as compare.test.ts

type Responses = Record<string, { data?: unknown; error?: unknown }>
let responses: Responses

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-09-24T04:00:00Z')) // 12:00 PHT, still the 24th — pins todayPHT()
  responses = {
    detachment_posts: { data: [] },
    idof_entries: { data: [] },
    detachment_post_proposals: { data: null },
  }
  vi.mocked(createClient).mockResolvedValue({
    from: (table: string) => {
      // `range` returns the query itself (a thenable) rather than a fresh
      // promise — `fetchAllRows` (detachment_posts / idof_entries, both now
      // paged) does `await q.order(...).range(from, to)`, and `await` on a
      // thenable follows its own `.then`, so this single `then` handler
      // serves both that call shape and the plain `.maybeSingle()` chain
      // (detachment_post_proposals via getOpenProposalId).
      const query: Record<string, unknown> = {
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
          Promise.resolve(responses[table]).then(resolve, reject),
      }
      for (const method of ['select', 'eq', 'in', 'is', 'maybeSingle', 'order', 'range']) query[method] = () => query
      return query
    },
  } as unknown as Awaited<ReturnType<typeof createClient>>)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('loadIdofMatchState — errors are surfaced, not swallowed', () => {
  it('throws when the posts read errors', async () => {
    responses.detachment_posts = { error: { message: 'unavailable' } }
    await expect(loadIdofMatchState('site')).rejects.toThrow('could not read posts')
  })
  it('throws when the idof read errors', async () => {
    responses.idof_entries = { error: { message: 'unavailable' } }
    await expect(loadIdofMatchState('site')).rejects.toThrow('could not read IDOF entries')
  })
  it('throws when the open-proposal read errors', async () => {
    responses.detachment_post_proposals = { error: { message: 'unavailable' } }
    await expect(loadIdofMatchState('site')).rejects.toThrow('could not read open proposal')
  })
})

describe('loadIdofMatchState — reads the rows and delegates to buildIdofMatchState', () => {
  it('assembles state from a live read, pinned to todayPHT() via fake timers', async () => {
    responses.detachment_posts = {
      data: [livePost({ post_code: 'DS-1', shift_filter: 'DS', post_type: 'permanent', is_active: true })],
    }
    responses.idof_entries = { data: [idofLine({ ds: 1 })] }
    responses.detachment_post_proposals = { data: { id: 'open-1' } }

    const state = await loadIdofMatchState('site')
    expect(state.today).toBe(TODAY)
    expect(state.openProposal).toBe(true)
    expect(state.live).toHaveLength(1)
    expect(state.idofs).toHaveLength(1)
    expect(state.hasPermanentPosts).toBe(true)
  })
})

describe('buildIdofMatchState — flag assembly (pure)', () => {
  it('assembles hasPermanentPosts/idofInForce/hasIdofRows/openProposal from a small fixture', () => {
    const live = [
      livePost({ post_code: 'DS-1', shift_filter: 'DS', post_type: 'permanent', is_active: true }),
      // An inactive permanent post must not count toward hasPermanentPosts.
      livePost({ post_code: 'DS-2', shift_filter: 'DS', post_type: 'permanent', is_active: false }),
    ]
    // Expired before TODAY — a real row on file (hasIdofRows), but it
    // authorizes nothing over the 7-day horizon (idofInForce stays false).
    const idofs = [idofLine({ ds: 1, start: '2026-01-01', end: '2026-01-31' })]

    const state = buildIdofMatchState(live, idofs, true, TODAY)
    expect(state.hasPermanentPosts).toBe(true)
    expect(state.hasIdofRows).toBe(true)
    expect(state.idofInForce).toBe(false)
    expect(state.openProposal).toBe(true)
    expect(state.today).toBe(TODAY)
    expect(state.live).toHaveLength(2)
    expect(state.idofs).toHaveLength(1)
    // 1 active permanent DS post vs 0 authorized (the line is expired) → mismatch.
    expect(state.cmp.mismatch).toBe(true)
  })

  it('reports every flag false/empty when posts, IDOF and proposals are all empty', () => {
    const state = buildIdofMatchState([], [], false, TODAY)
    expect(state.hasPermanentPosts).toBe(false)
    expect(state.hasIdofRows).toBe(false)
    expect(state.idofInForce).toBe(false)
    expect(state.openProposal).toBe(false)
    expect(state.cmp.mismatch).toBe(false)
  })

  // Isolates the is_active exclusion the mixed-fixture test above can't: that
  // fixture also has an ACTIVE permanent post, so hasPermanentPosts reads
  // true either way and a broken `p.is_active &&` filter wouldn't be caught.
  it('excludes an inactive-only permanent pool from hasPermanentPosts', () => {
    const live = [livePost({ post_code: 'DS-1', shift_filter: 'DS', post_type: 'permanent', is_active: false })]
    const state = buildIdofMatchState(live, [], false, TODAY)
    expect(state.hasPermanentPosts).toBe(false)
  })
})

describe('buildIdofMatchState — hasInactivePostsOnly', () => {
  it('true when post rows exist but every one is inactive (any post_type)', () => {
    const live = [
      livePost({ post_code: 'DS-1', post_type: 'permanent', is_active: false }),
      livePost({ post_code: 'TMP-1', post_type: 'temporary', is_active: false }),
    ]
    const state = buildIdofMatchState(live, [], false, TODAY)
    expect(state.hasInactivePostsOnly).toBe(true)
  })

  it('false when at least one post is active, even alongside inactive ones', () => {
    const live = [
      livePost({ post_code: 'DS-1', post_type: 'permanent', is_active: true }),
      livePost({ post_code: 'DS-2', post_type: 'permanent', is_active: false }),
    ]
    const state = buildIdofMatchState(live, [], false, TODAY)
    expect(state.hasInactivePostsOnly).toBe(false)
  })

  it('false when there are no post rows at all — distinct from "all inactive"', () => {
    const state = buildIdofMatchState([], [], false, TODAY)
    expect(state.hasInactivePostsOnly).toBe(false)
  })
})
