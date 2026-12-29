// lib/post-proposals/read.test.ts
//
// loadSitePostsAndIdofs (P2 review finding): detachment_posts / idof_entries
// were read with a single unpaginated .select() — PostgREST's 1,000-row
// response cap silently drops rows past 1,000. Both reads must go through
// fetchAllRows. The function's contract (its own docstring) is to never
// throw — it returns postsError/idofError strings — so a failed page must
// come back the same way, not as a rejection.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createClient } from '@/lib/supabase/server'
import { listProposals, loadSitePostsAndIdofs, mapLivePostRow, mapProposalItemRows } from './read'
import { editorActions, editorReducer } from '@/components/post-proposals/editor-state'

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn() }))

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>

/** A `from()` that pages real rows in fixed-size chunks per table, like
 *  PostgREST's `.range()` — the fixture fetchAllRows needs to prove it
 *  actually walks past the first page. */
function pagedFrom(tables: Record<string, Row[]>) {
  return (table: string) => {
    const rows = tables[table] ?? []
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const query: any = {
      select: () => query,
      eq: () => query,
      order: () => query,
      range: async (from: number, to: number) => ({ data: rows.slice(from, to + 1), error: null }),
    }
    return query
  }
}

function post(n: number): Row {
  return {
    id: `post-${String(n).padStart(4, '0')}`, post_code: `DS-${n}`, post_name: `DS-${n}`, display_order: n,
    shift_filter: 'DS', command_role: null, days_active: [], post_type: 'permanent', is_active: true,
    updated_at: 't0', area_id: null, ds_start: null, ds_end: null, ns_start: null, ns_end: null,
  }
}

// A fresh detachmentId per test — loadSitePostsAndIdofs is wrapped in React's
// `cache()`, which memoizes by argument; reusing the same id across `it()`
// blocks with different mocked responses would read a stale cached result
// from an earlier test instead of exercising this test's fixture.
let nextId = 0
function siteId() { return `site-${++nextId}` }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('loadSitePostsAndIdofs — pagination past the 1,000-row cap', () => {
  it('pages detachment_posts: a 1,200-row table returns every row, not just the first 1,000', async () => {
    const posts = Array.from({ length: 1200 }, (_, i) => post(i))
    vi.mocked(createClient).mockResolvedValue({ from: pagedFrom({ detachment_posts: posts, idof_entries: [] }) } as unknown as Awaited<ReturnType<typeof createClient>>)

    const { live, postsError, idofError } = await loadSitePostsAndIdofs(siteId())
    expect(postsError).toBeNull()
    expect(idofError).toBeNull()
    expect(live).toHaveLength(1200)
    expect(new Set(live.map((p) => p.id)).size).toBe(1200)
  })

  it('pages idof_entries: a 1,500-row ledger returns every row', async () => {
    const idofRows = Array.from({ length: 1500 }, (_, i) => ({ id: `idof-${i}`, detachment_id: 'site' }))
    vi.mocked(createClient).mockResolvedValue({ from: pagedFrom({ detachment_posts: [], idof_entries: idofRows }) } as unknown as Awaited<ReturnType<typeof createClient>>)

    const { ledger, postsError, idofError } = await loadSitePostsAndIdofs(siteId())
    expect(idofError).toBeNull()
    expect(postsError).toBeNull()
    expect(ledger).toHaveLength(1500)
  })

  it('returns postsError as a string (never throws) when the posts page read fails, and still resolves idof_entries', async () => {
    const idofRows = [{ id: 'idof-1', detachment_id: 'site' }]
    vi.mocked(createClient).mockResolvedValue({
      from: (table: string) => {
        if (table === 'detachment_posts') {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const q: any = { select: () => q, eq: () => q, order: () => q, range: async () => ({ data: null, error: { message: 'posts unavailable' } }) }
          return q
        }
        return pagedFrom({ idof_entries: idofRows })(table)
      },
    } as unknown as Awaited<ReturnType<typeof createClient>>)

    const result = await loadSitePostsAndIdofs(siteId())
    expect(result.postsError).toBe('posts unavailable')
    expect(result.live).toEqual([])
    expect(result.idofError).toBeNull()
    expect(result.ledger).toHaveLength(1)
  })

  it('returns idofError as a string (never throws) when the idof page read fails, and still resolves detachment_posts', async () => {
    const posts = [post(1)]
    vi.mocked(createClient).mockResolvedValue({
      from: (table: string) => {
        if (table === 'idof_entries') {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const q: any = { select: () => q, eq: () => q, order: () => q, range: async () => ({ data: null, error: { message: 'idof unavailable' } }) }
          return q
        }
        return pagedFrom({ detachment_posts: posts })(table)
      },
    } as unknown as Awaited<ReturnType<typeof createClient>>)

    const result = await loadSitePostsAndIdofs(siteId())
    expect(result.idofError).toBe('idof unavailable')
    expect(result.ledger).toEqual([])
    expect(result.postsError).toBeNull()
    expect(result.live).toHaveLength(1)
  })
})

describe('listProposals — proposer names', () => {
  /** from(): proposals are awaited directly; the other tables are paged with .range() (selectAllInChunks -> fetchAllRows). */
  function proposalsFrom(tables: Record<string, Row[]>) {
    return (table: string) => {
      const rows = tables[table] ?? []
      let inFilter: [string, unknown[]] | null = null
      let overlaps: [string, string[]] | null = null
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const q: any = {
        select: () => q, is: () => q, order: () => q,
        in: (c: string, v: unknown[]) => { inFilter = [c, v]; return q },
        overlaps: (c: string, v: string[]) => { overlaps = [c, v]; return q },
        range: async (from: number, to: number) => {
          let r = rows
          if (inFilter && table !== 'detachment_post_proposals') r = r.filter((x) => inFilter![1].includes(x[inFilter![0]]))
          if (overlaps) r = r.filter((x) => ((x[overlaps![0]] as string[] | null) ?? []).some((v) => overlaps![1].includes(v)))
          return { data: r.slice(from, to + 1), error: null, status: 200 }
        },
        then: (resolve: (v: unknown) => unknown) => resolve({ data: rows, error: null }),
      }
      return q
    }
  }
  const proposal = (id: string, proposed_by: string) => ({
    id, detachment_id: 'd1', status: 'submitted', proposed_by, submitted_at: null, reviewed_at: null,
    created_at: 't0', updated_at: 't0', enable_dar: false, idof_entry_id: null, detachments: { name: 'Alpha', clients: { name: 'C' } },
  })

  it('names a proposer signed in with a linked login by their EMPLOYEE name, then falls back to the profile', async () => {
    vi.mocked(createClient).mockResolvedValue({
      from: proposalsFrom({
        detachment_post_proposals: [proposal('p1', 'u-alias'), proposal('p2', 'u-prof')],
        detachment_post_proposal_items: [],
        employees: [{ id: 'e1', full_name: 'Santos, Sally', user_id: null, linked_user_ids: ['u-alias'] }],
        profiles: [{ id: 'u-prof', first_name: 'Pat', last_name: 'Rivera', email: 'p@x.ph' }],
      }),
    } as unknown as Awaited<ReturnType<typeof createClient>>)
    const rows = await listProposals(['submitted'])
    expect(rows.map((r) => [r.id, r.proposerName])).toEqual([['p1', 'Santos, Sally'], ['p2', 'Pat Rivera']])
  })
})

describe('listProposals — a failed read throws, never an empty queue', () => {
  const proposal = {
    id: 'p1', detachment_id: 'd1', status: 'submitted', proposed_by: 'u1', submitted_at: null, reviewed_at: null,
    created_at: 't0', updated_at: 't0', enable_dar: false, idof_entry_id: null, detachments: { name: 'Alpha', clients: { name: 'C' } },
  }
  /** The proposals read resolves via then(); every other table resolves via .range() (selectAllInChunks -> fetchAllRows). */
  function fromWithFailure(failing: string) {
    return (table: string) => {
      const fail = table === failing
      const result = fail ? { data: null, error: { message: 'boom' }, status: 500 } : { data: table === 'detachment_post_proposals' ? [proposal] : [], error: null, status: 200 }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const q: any = {
        select: () => q, is: () => q, order: () => q, in: () => q, overlaps: () => q,
        range: async () => result,
        then: (resolve: (v: unknown) => unknown) => resolve(result),
      }
      return q
    }
  }

  it('throws when the main proposals read fails (not [])', async () => {
    vi.mocked(createClient).mockResolvedValue({ from: fromWithFailure('detachment_post_proposals') } as unknown as Awaited<ReturnType<typeof createClient>>)
    await expect(listProposals(['submitted'])).rejects.toThrow('listProposals: boom')
  })

  it('throws when the items chunk read fails (counts never silently 0)', async () => {
    vi.mocked(createClient).mockResolvedValue({ from: fromWithFailure('detachment_post_proposal_items') } as unknown as Awaited<ReturnType<typeof createClient>>)
    await expect(listProposals(['submitted'])).rejects.toBeDefined()
  })

  it('throws when the proposer-name chunk read fails (names never silently dropped)', async () => {
    vi.mocked(createClient).mockResolvedValue({ from: fromWithFailure('employees') } as unknown as Awaited<ReturnType<typeof createClient>>)
    await expect(listProposals(['submitted'])).rejects.toBeDefined()
  })
})

// A reopened draft: the grid keys an existing post's row by the POST id. An item keyed by its own row id is missed, so an edit
// adds a second item for the same post (the save is then refused by the one-item-per-post rule) and Revert does nothing.
describe('mapProposalItemRows — a saved change stays one row in the editor', () => {
  it('editing, then reverting, a post the saved draft already changes works on that one item', () => {
    const live = mapLivePostRow(post(1))
    const loaded = mapProposalItemRows([{
      ...post(1), id: 'item-1', op: 'update', post_id: live.id, expected_updated_at: 't0', sort_order: 1,
      post_name: 'Saved name', note: null,
    }])

    const edited = editorReducer({ items: loaded, dirty: false }, editorActions.editRow(live.id, { post_code: 'DS-9' }), [live])
    expect(edited.items).toEqual([expect.objectContaining({ post_id: live.id, post_name: 'Saved name', post_code: 'DS-9' })])

    expect(editorReducer(edited, editorActions.removeRow(live.id), [live]).items).toEqual([])
  })
})
