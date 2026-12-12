import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  before: { id: 'p1', detachment_id: 'det-1' } as unknown,
  updateResult: { data: { id: 'p1' }, error: null, status: 200 } as { data: unknown; error: null | { code?: string; message: string }; status: number },
  adminThrow: null as unknown, beforeThrow: null as unknown, updateThrow: null as unknown,
  updates: 0, breadcrumb: vi.fn(), revalidate: vi.fn(),
}))
vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => h.revalidate(...a) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => { if (h.adminThrow) throw h.adminThrow }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: { dar: { pool_change: 'pc' } },
}))
vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: (...a: unknown[]) => h.breadcrumb(...a) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => { if (h.beforeThrow) throw h.beforeThrow; return { data: h.before, error: null } } }) }),
      update: () => ({
        eq: () => ({ eq: () => ({ select: () => ({ single: async () => {
          h.updates += 1
          if (h.updateThrow) throw h.updateThrow
          return h.updateResult
        } }) }) }),
      }),
    }),
  }),
}))

import { deactivateDetachmentPost } from '../actions'   // R10: posts/__tests__ → posts/actions.ts

const REFUSED = 'Could not deactivate the post — try again.'
const UNCERTAIN = 'Deactivate failed — check your connection and try again. It may already be deactivated.'
const FAILED = 'Deactivate failed — check your connection and try again.'
const crumb = (category: string, message: string) => ({ category, message, level: 'warning' })

beforeEach(() => {
  h.before = { id: 'p1', detachment_id: 'det-1' }
  h.updateResult = { data: { id: 'p1' }, error: null, status: 200 }
  h.adminThrow = null; h.beforeThrow = null; h.updateThrow = null; h.updates = 0
  h.breadcrumb.mockReset(); h.revalidate.mockReset()
})

describe('deactivateDetachmentPost — a returned write error', () => {
  it('a definite refusal → fixed sentence, no uncertain flag, no revalidate, code-only breadcrumb', async () => {
    const message = 'new row for relation "detachment_posts" violates check constraint "c"'
    h.updateResult = { data: null, error: { code: '23514', message }, status: 400 }
    const res = await deactivateDetachmentPost('p1', 'u1')
    expect(res).toEqual({ error: REFUSED })
    expect(res).not.toHaveProperty('uncertain')
    expect(JSON.stringify(res)).not.toContain(message)
    expect(h.revalidate).not.toHaveBeenCalled()
    expect(h.breadcrumb).toHaveBeenCalledWith(crumb('db.error.redacted', '23514'))
  })
  it('the optimistic-lock miss (PGRST116) keeps its own sentence, is definite, leaves no redaction breadcrumb', async () => {
    h.updateResult = { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' }, status: 406 }
    const res = await deactivateDetachmentPost('p1', 'u1')
    expect(res).toEqual({ error: 'Another admin edited this post. Refresh and try again.' })
    expect(h.breadcrumb).not.toHaveBeenCalled()
  })
  it('a deliberate P0001 raise keeps its message', async () => {
    h.updateResult = { data: null, error: { code: 'P0001', message: 'A post with open DAR entries cannot be deactivated.' }, status: 400 }
    expect(await deactivateDetachmentPost('p1', 'u1')).toEqual({ error: 'A post with open DAR entries cannot be deactivated.' })
  })
  it.each([
    ['a network failure (status 0, empty code)', { code: '', message: 'TypeError: Failed to fetch' }, 0],
    ['a connection-class code (08006)', { code: '08006', message: 'connection failure' }, 503],
    ['a PostgREST cannot-reach code (PGRST000)', { code: 'PGRST000', message: 'Could not connect with the database' }, 503],
  ])('%s → UNCERTAIN: maybe-deactivated sentence + uncertain:true, raw absent', async (_n, error, status) => {
    h.updateResult = { data: null, error, status }
    const res = await deactivateDetachmentPost('p1', 'u1')
    expect(res).toEqual({ error: UNCERTAIN, uncertain: true })
    expect(JSON.stringify(res)).not.toContain(error.message)
    expect(h.revalidate).not.toHaveBeenCalled()
  })
  it('Post not found is unchanged; success is { ok: true } and revalidates once', async () => {
    h.before = null
    expect(await deactivateDetachmentPost('p1', 'u1')).toEqual({ error: 'Post not found' })
    expect(h.updates).toBe(0)
    h.before = { id: 'p1', detachment_id: 'det-1' }
    expect(await deactivateDetachmentPost('p1', 'u1')).toEqual({ ok: true })
    expect(h.revalidate).toHaveBeenCalledTimes(1)
  })
})

describe('deactivateDetachmentPost — an exception inside the action', () => {
  it('requireAdmin throwing "Forbidden: admin role required" → the permission sentence, nothing updated', async () => {
    h.adminThrow = new Error('Forbidden: admin role required')
    expect(await deactivateDetachmentPost('p1', 'u1')).toEqual({ error: "You don't have permission to do that." })
    expect(h.updates).toBe(0)
  })
  it('a NEXT_REDIRECT is rethrown', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    h.adminThrow = redirect
    await expect(deactivateDetachmentPost('p1', 'u1')).rejects.toBe(redirect)
  })
  it('thrown BEFORE the update is issued (the lookup) → fixed sentence, no uncertain, raw absent', async () => {
    h.beforeThrow = new Error('connect ECONNREFUSED 10.0.0.5:5432')
    const res = await deactivateDetachmentPost('p1', 'u1')
    expect(res).toEqual({ error: FAILED })
    expect(res).not.toHaveProperty('uncertain')
    expect(JSON.stringify(res)).not.toContain('ECONNREFUSED')
    expect(h.updates).toBe(0)
  })
  it('thrown AT the update (the request rejects) → UNCERTAIN', async () => {
    h.updateThrow = new Error('socket hang up')
    expect(await deactivateDetachmentPost('p1', 'u1')).toEqual({ error: UNCERTAIN, uncertain: true })
    expect(h.updates).toBe(1)
  })
})
