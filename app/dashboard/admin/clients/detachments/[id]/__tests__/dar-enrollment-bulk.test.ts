// Bulk DAR enrol must not restamp rows that are ALREADY enrolled: dar_enabled_at is the "Active since"
// date (edited by hand via setDarEnrolledAt) and the compliance RPC counts days from it, so
// overwriting it with "now" silently erases history. The fake below applies .in()/.eq() filters
// faithfully, so the assertions are about the rows' resulting state, not the call shape.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getAdminContext, requireSectionEdit, createClient, logAuditEvent, revalidatePath } = vi.hoisted(() => ({
  getAdminContext: vi.fn(),
  requireSectionEdit: vi.fn(),
  createClient: vi.fn(),
  logAuditEvent: vi.fn(),
  revalidatePath: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ getAdminContext }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent, AUDIT_ACTIONS: { dar: { enrollment_changed: 'dar.enrollment_changed' } } }))
vi.mock('next/cache', () => ({ revalidatePath }))

import { toggleDarEnrollment, toggleDarEnrollmentBulk } from '../dar-enrollment-action'

type Row = { id: string; is_dar_enabled: boolean; dar_enabled_at: string | null; dar_enabled_by_user_id: string | null }
const OLD = '2026-08-01T04:00:00.000Z'

let rows: Row[]
let readError: { message: string } | null
let writeError: { message: string } | null
let posts: { id: string; detachment_id: string; is_active: boolean }[]
let postsError: { message: string } | null
let updates: { ids: string[]; patch: Record<string, unknown>; eq: [string, unknown][] }[]

// Chainable fake of the two query shapes the action uses:
//   .select('id').in('id', ids).eq(col, v)           -> { data, error }
//   .update(patch).in('id', ids)[.eq(col, v)].select('id')  -> { data: [{ id }], error }
function fakeSupabase() {
  return {
    from: (table: string) => {
      if (table === 'detachment_posts') return fakePosts()
      expect(table).toBe('detachments')
      let mode: 'select' | 'update' = 'select'
      let patch: Record<string, unknown> = {}
      let ids: string[] = []
      const eqs: [string, unknown][] = []
      const q: Record<string, unknown> = {}
      const matched = () => rows.filter(r => ids.includes(r.id) && eqs.every(([c, v]) => (r as Record<string, unknown>)[c] === v))
      q.select = () => { if (mode !== 'update') mode = 'select'; return q }
      q.update = (p: Record<string, unknown>) => { mode = 'update'; patch = p; return q }
      q.in = (_c: string, v: string[]) => { ids = v; return q }
      q.eq = (c: string, v: unknown) => { eqs.push([c, v]); return q }
      q.then = (resolve: (v: unknown) => void) => {
        if (mode === 'select') {
          resolve(readError ? { data: null, error: readError } : { data: matched().map(r => ({ id: r.id })), error: null })
          return
        }
        if (writeError) { resolve({ error: writeError, data: null }); return }
        const hit = matched()
        updates.push({ ids, patch, eq: [...eqs] })
        for (const r of hit) Object.assign(r, patch)
        resolve({ error: null, data: hit.map(r => ({ id: r.id })) })
      }
      return q
    },
  }
}

// detachment_posts: the per-site head count and the chunked, paged read. Answers at most 1,000 rows, like PostgREST.
function fakePosts() {
  const filters: ((p: Record<string, unknown>) => boolean)[] = []
  let head = false
  let from = 0
  let to = 999
  const q: Record<string, unknown> = {}
  q.select = (_c: string, opts?: { head?: boolean }) => { head = !!opts?.head; return q }
  q.eq = (c: string, v: unknown) => { filters.push(p => p[c] === v); return q }
  q.in = (c: string, v: unknown[]) => { filters.push(p => v.includes(p[c])); return q }
  q.order = () => q
  q.range = (a: number, b: number) => { from = a; to = b; return q }
  q.then = (resolve: (v: unknown) => void) => {
    if (postsError) { resolve({ data: null, count: null, error: postsError }); return }
    const hit = posts.filter(p => filters.every(f => f(p)))
    resolve(head ? { data: null, count: hit.length, error: null } : { data: hit.slice(from, Math.min(to + 1, from + 1000)), error: null })
  }
  return q
}

beforeEach(() => {
  vi.clearAllMocks()
  rows = [
    { id: 'new-1', is_dar_enabled: false, dar_enabled_at: null, dar_enabled_by_user_id: null },
    { id: 'old-1', is_dar_enabled: true, dar_enabled_at: OLD, dar_enabled_by_user_id: 'someone-else' },
    { id: 'new-2', is_dar_enabled: false, dar_enabled_at: null, dar_enabled_by_user_id: null },
  ]
  readError = null
  writeError = null
  posts = rows.map(r => ({ id: `post-${r.id}`, detachment_id: r.id, is_active: true }))
  postsError = null
  updates = []
  getAdminContext.mockResolvedValue({ userId: 'admin-1' })
  requireSectionEdit.mockResolvedValue({ ok: true })
  createClient.mockResolvedValue(fakeSupabase())
  logAuditEvent.mockResolvedValue(undefined)
})

describe('toggleDarEnrollmentBulk — enrolling', () => {
  it("leaves an already-enrolled row's dar_enabled_at and enroller untouched, stamps the new rows", async () => {
    const res = await toggleDarEnrollmentBulk(['new-1', 'old-1', 'new-2'], true)
    const byId = Object.fromEntries(rows.map(r => [r.id, r]))
    expect(byId['old-1'].dar_enabled_at).toBe(OLD)
    expect(byId['old-1'].dar_enabled_by_user_id).toBe('someone-else')
    for (const id of ['new-1', 'new-2']) {
      expect(byId[id].is_dar_enabled).toBe(true)
      expect(byId[id].dar_enabled_at).not.toBeNull()
      expect(byId[id].dar_enabled_by_user_id).toBe('admin-1')
    }
    // honest counts: 2 newly enrolled, 1 already enrolled
    expect(res).toEqual({ ok: true, count: 2, already: 1, noPosts: 0 })
  })

  it('writes only the not-yet-enrolled ids, guarded by is_dar_enabled=false (race-safe)', async () => {
    await toggleDarEnrollmentBulk(['new-1', 'old-1', 'new-2'], true)
    expect(updates).toHaveLength(1)
    expect(updates[0].ids).toEqual(['new-1', 'new-2'])
    expect(updates[0].eq).toContainEqual(['is_dar_enabled', false])
  })

  it('audits only the rows it actually enrolled', async () => {
    await toggleDarEnrollmentBulk(['new-1', 'old-1', 'new-2'], true)
    expect(logAuditEvent.mock.calls.map(c => c[0].resourceId)).toEqual(['new-1', 'new-2'])
  })

  it('does not audit or count an id the UPDATE did not return (RLS-hidden or lost a race)', async () => {
    // new-2 is enrolled by someone else after the lookup but before the write: the guarded UPDATE skips it.
    const real = fakeSupabase()
    createClient.mockResolvedValue({
      from: (t: string) => {
        const q = real.from(t) as Record<string, (...a: unknown[]) => unknown>
        const update = q.update
        q.update = (...a: unknown[]) => {
          const r = rows.find(x => x.id === 'new-2')!
          r.is_dar_enabled = true
          return update(...a)
        }
        return q
      },
    })
    const res = await toggleDarEnrollmentBulk(['new-1', 'new-2'], true)
    expect(res).toEqual({ ok: true, count: 1, already: 0, noPosts: 0 })
    expect(logAuditEvent.mock.calls.map(c => c[0].resourceId)).toEqual(['new-1'])
  })

  it('all already enrolled: no write at all, count 0, already = all', async () => {
    const res = await toggleDarEnrollmentBulk(['old-1'], true)
    expect(updates).toHaveLength(0)
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(rows.find(r => r.id === 'old-1')?.dar_enabled_at).toBe(OLD)
    expect(res).toEqual({ ok: true, count: 0, already: 1, noPosts: 0 })
  })

  it('an id the caller cannot see (RLS) is neither enrolled nor counted as already enrolled', async () => {
    posts.push({ id: 'post-ghost', detachment_id: 'ghost', is_active: true })
    const res = await toggleDarEnrollmentBulk(['new-1', 'ghost'], true)
    expect(res).toEqual({ ok: true, count: 1, already: 0, noPosts: 0 })
  })

  // Catches: DAR switched on where nobody can file it, and a single capped read reporting a site with posts as having none.
  it('skips and reports sites with no active post, reading past the 1,000-row cap', async () => {
    posts = [
      ...Array.from({ length: 1200 }, (_, i) => ({ id: `a-${i}`, detachment_id: 'new-1', is_active: true })),
      { id: 'b', detachment_id: 'new-2', is_active: true },
      { id: 'c', detachment_id: 'new-3', is_active: false },
    ]
    rows.push({ id: 'new-3', is_dar_enabled: false, dar_enabled_at: null, dar_enabled_by_user_id: null })
    const res = await toggleDarEnrollmentBulk(['new-1', 'new-2', 'new-3'], true)
    expect(res).toEqual({ ok: true, count: 2, already: 0, noPosts: 1 })
    expect(rows.find(r => r.id === 'new-3')?.is_dar_enabled).toBe(false)
  })

  it('all selected have no posts: ok with count 0 and no write', async () => {
    posts = []
    expect(await toggleDarEnrollmentBulk(['new-1', 'new-2'], true)).toEqual({ ok: true, count: 0, already: 0, noPosts: 2 })
    expect(updates).toHaveLength(0)
  })

  it('a failing post lookup refuses and writes nothing', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    postsError = { message: 'database unavailable' }
    expect(await toggleDarEnrollmentBulk(['new-1'], true)).toEqual({ error: "Could not check this site's posts. Try again." })
    expect(updates).toHaveLength(0)
    spy.mockRestore()
  })

  it('a failing enrolled-lookup returns a neutral error and writes nothing', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    readError = { message: 'relation "detachments" secret detail' }
    const res = await toggleDarEnrollmentBulk(['new-1'], true)
    expect(res).toEqual({ error: 'Could not check which detachments are already enrolled. Reload and try again.' })
    expect(updates).toHaveLength(0)
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })

  it('keeps its gates: empty and over-100 selections are refused before any query', async () => {
    expect(await toggleDarEnrollmentBulk([], true)).toEqual({ error: 'No detachments selected' })
    expect(await toggleDarEnrollmentBulk(Array.from({ length: 101 }, (_, i) => `d${i}`), true)).toEqual({ error: 'Too many selected (max 100)' })
    expect(createClient).not.toHaveBeenCalled()
  })

  it('keeps its section gate', async () => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'No access' })
    expect(await toggleDarEnrollmentBulk(['new-1'], true)).toEqual({ error: 'No access' })
    expect(createClient).not.toHaveBeenCalled()
  })
})

describe('toggleDarEnrollmentBulk — un-enrolling', () => {
  it('audits and counts only the rows the UPDATE returned (an RLS-hidden id is neither)', async () => {
    const res = await toggleDarEnrollmentBulk(['old-1', 'ghost'], false)
    expect(res).toEqual({ ok: true, count: 1, already: 0, noPosts: 0 })
    expect(logAuditEvent.mock.calls.map(c => c[0].resourceId)).toEqual(['old-1'])
  })

  it('flips is_dar_enabled off for enrolled ids only, keeps dar_enabled_at; an already un-enrolled id is "already", not changed or audited', async () => {
    const res = await toggleDarEnrollmentBulk(['old-1', 'new-1'], false)
    expect(res).toEqual({ ok: true, count: 1, already: 1, noPosts: 0 })
    expect(rows.find(r => r.id === 'old-1')).toMatchObject({ is_dar_enabled: false, dar_enabled_at: OLD })
    expect(updates[0].patch).toEqual({ is_dar_enabled: false })
    expect(logAuditEvent.mock.calls.map(c => c[0].resourceId)).toEqual(['old-1'])
  })

  it('all already un-enrolled: no write at all, count 0, already = all', async () => {
    const res = await toggleDarEnrollmentBulk(['new-1'], false)
    expect(res).toEqual({ ok: true, count: 0, already: 1, noPosts: 0 })
    expect(updates).toHaveLength(0)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})

// Catches: DAR switched on at a site with no active post, so nobody can file its hours.
describe('toggleDarEnrollment — a site needs an active post', () => {
  const REFUSAL = 'This site has no active posts yet. Add its posts first, then turn DAR on.'

  it('refuses to turn DAR on with only inactive posts, and writes nothing', async () => {
    posts = [{ id: 'p', detachment_id: 'new-1', is_active: false }]
    expect(await toggleDarEnrollment('new-1', true)).toEqual({ error: REFUSAL })
    expect(updates).toHaveLength(0)
  })

  it('turns DAR on with one active post', async () => {
    createClient.mockResolvedValue({ from: (t: string) => {
      const q = fakeSupabase().from(t) as Record<string, unknown>
      // the single toggle filters by id only
      if (t === 'detachments') q.eq = () => q
      return q
    } })
    expect(await toggleDarEnrollment('new-1', true)).toEqual({ ok: true })
    expect(updates).toHaveLength(1)
  })

  it('refuses when the posts cannot be read', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    postsError = { message: 'database unavailable' }
    expect(await toggleDarEnrollment('new-1', true)).toEqual({ error: "Could not check this site's posts. Try again." })
    expect(updates).toHaveLength(0)
    spy.mockRestore()
  })

  it('never blocks turning DAR off', async () => {
    posts = []
    createClient.mockResolvedValue({ from: (t: string) => {
      const q = fakeSupabase().from(t) as Record<string, unknown>
      q.eq = () => q
      return q
    } })
    expect(await toggleDarEnrollment('old-1', false)).toEqual({ ok: true })
  })
})
