import { describe, it, expect, vi, beforeEach } from 'vitest'

// deleteArea / the shared fail() — what a returned write error and an exception report (R6, R7).
const h = vi.hoisted(() => ({
  before: { id: 'a1', detachment_id: 'det-1' } as unknown,
  deleteResult: { error: null, status: 204 } as { error: null | { code?: string; message: string }; status: number },
  adminThrow: null as unknown, clientThrow: null as unknown, beforeThrow: null as unknown,
  deleteThrow: null as unknown, scrubThrow: null as unknown,
  gate: { ok: true } as { ok: boolean; error?: string },
  deletes: 0, breadcrumb: vi.fn(), revalidate: vi.fn(),
}))
vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => h.revalidate(...a) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => { if (h.adminThrow) throw h.adminThrow }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(async () => h.gate) }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: { post_inspections: { quadrant_change: 'qc', assignment_change: 'ac' } },
}))
vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: (...a: unknown[]) => h.breadcrumb(...a) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    if (h.clientThrow) throw h.clientThrow
    return {
      from: (table: string) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const q: any = {
          select: () => q, eq: () => q, contains: () => q,
          maybeSingle: async () => { if (h.beforeThrow) throw h.beforeThrow; return { data: h.before, error: null } },
          delete: () => ({ eq: async () => { h.deletes += 1; if (h.deleteThrow) throw h.deleteThrow; return h.deleteResult } }),
          update: () => ({ eq: async () => ({ error: null }) }),
          // the awaited assignments read after the delete (the stale-quadrant_ids scrub)
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
            (table === 'inspection_assignments' && h.scrubThrow ? Promise.reject(h.scrubThrow) : Promise.resolve({ data: [], error: null })).then(res, rej),
        }
        return q
      },
    }
  },
}))

import { createArea, renameArea, recolorArea, moveArea, deleteArea, setAreaLead } from '../actions'

const REFUSED = 'Could not delete the area — try again.'
const UNCERTAIN = 'Delete failed — check your connection and try again. It may already be deleted.'
const FAILED = 'Delete failed — check your connection and try again.'
const DENIED = "You don't have permission to do that."
const crumb = (category: string, message: string) => ({ category, message, level: 'warning' })

beforeEach(() => {
  h.before = { id: 'a1', detachment_id: 'det-1' }
  h.deleteResult = { error: null, status: 204 }
  h.adminThrow = null; h.clientThrow = null; h.beforeThrow = null; h.deleteThrow = null; h.scrubThrow = null
  h.gate = { ok: true }; h.deletes = 0
  h.breadcrumb.mockReset(); h.revalidate.mockReset()
})

describe('deleteArea — a returned write error', () => {
  it.each([
    ['a foreign-key violation', '23503', 409, 'update or delete on table "inspection_quadrants" violates foreign key constraint "x_fk"'],
    ['an RLS denial', '42501', 403, 'new row violates row-level security policy for table "inspection_quadrants"'],
  ])('%s → DEFINITE: fixed sentence, no uncertain flag, no revalidate, code-only breadcrumb', async (_n, code, status, message) => {
    h.deleteResult = { error: { code, message }, status }
    const res = await deleteArea('a1')
    expect(res).toEqual({ error: REFUSED })
    expect(res).not.toHaveProperty('uncertain')
    expect(JSON.stringify(res)).not.toContain(message)
    expect(h.revalidate).not.toHaveBeenCalled()
    expect(h.breadcrumb).toHaveBeenCalledWith(crumb('db.error.redacted', code))
  })
  it('a deliberate P0001 raise keeps its message', async () => {
    h.deleteResult = { error: { code: 'P0001', message: 'This area still has an active inspection round.' }, status: 400 }
    expect(await deleteArea('a1')).toEqual({ error: 'This area still has an active inspection round.' })
  })
  it.each([
    ['a network failure (status 0, empty code)', { code: '', message: 'TypeError: Failed to fetch' }, 0],
    ['a connection-class code (08006)', { code: '08006', message: 'connection failure' }, 503],
    ['a server-shutdown code (57P01)', { code: '57P01', message: 'terminating connection due to administrator command' }, 503],
    ['a PostgREST cannot-reach code (PGRST000)', { code: 'PGRST000', message: 'Could not connect with the database' }, 503],
  ])('%s → UNCERTAIN: maybe-deleted sentence + uncertain:true, raw absent, no revalidate ran', async (_n, error, status) => {
    h.deleteResult = { error, status }
    const res = await deleteArea('a1')
    expect(res).toEqual({ error: UNCERTAIN, uncertain: true })
    expect(JSON.stringify(res)).not.toContain(error.message)
    expect(h.revalidate).not.toHaveBeenCalled()
  })
  it('Area not found is unchanged (no write); success is { ok: true } and revalidates once', async () => {
    h.before = null
    expect(await deleteArea('a1')).toEqual({ error: 'Area not found' })
    expect(h.deletes).toBe(0)
    h.before = { id: 'a1', detachment_id: 'det-1' }
    expect(await deleteArea('a1')).toEqual({ ok: true })
    expect(h.revalidate).toHaveBeenCalledTimes(1)
  })
  it('a section-edit gate that RETURNS a refusal is passed on unchanged (a fixed sentence), no write', async () => {
    h.gate = { ok: false, error: 'Read-only access for your classification' }
    expect(await deleteArea('a1')).toEqual({ error: 'Read-only access for your classification' })
    expect(h.deletes).toBe(0)
  })
})

describe('deleteArea — an exception inside the action', () => {
  it('requireAdmin throwing "Forbidden: admin role required" → the permission sentence, no write', async () => {
    h.adminThrow = new Error('Forbidden: admin role required')
    expect(await deleteArea('a1')).toEqual({ error: DENIED })
    expect(h.deletes).toBe(0)
  })
  it('a NEXT_REDIRECT (signed out) is rethrown', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    h.adminThrow = redirect
    await expect(deleteArea('a1')).rejects.toBe(redirect)
  })
  it('thrown BEFORE the delete is issued (the lookup) → fixed sentence, no uncertain, raw absent, nothing deleted', async () => {
    h.beforeThrow = new Error('connect ECONNREFUSED 10.0.0.5:5432')
    const res = await deleteArea('a1')
    expect(res).toEqual({ error: FAILED })
    expect(res).not.toHaveProperty('uncertain')
    expect(JSON.stringify(res)).not.toContain('ECONNREFUSED')
    expect(h.deletes).toBe(0)
  })
  it('thrown AT the delete (the request rejects) → UNCERTAIN', async () => {
    h.deleteThrow = new Error('socket hang up')
    expect(await deleteArea('a1')).toEqual({ error: UNCERTAIN, uncertain: true })
    expect(h.deletes).toBe(1)
  })
  it('thrown AFTER the delete landed (the scrub read) → UNCERTAIN, revalidate never reached', async () => {
    h.scrubThrow = new Error('terminating connection due to administrator command')
    expect(await deleteArea('a1')).toEqual({ error: UNCERTAIN, uncertain: true })
    expect(h.revalidate).not.toHaveBeenCalled()
  })
})

// The shared fail() helper: every sibling area action used to return err.message for ANY exception.
describe('the sibling area actions — fail() no longer returns raw exception text', () => {
  const SIBLINGS: Array<[string, () => Promise<{ error?: string; uncertain?: true }>, string]> = [
    ['createArea', () => createArea('det-1', 'Lobby'), 'Create failed — check your connection and try again.'],
    ['renameArea', () => renameArea('a1', 'Lobby', 'u'), 'Rename failed — check your connection and try again.'],
    ['recolorArea', () => recolorArea('a1', '#2563eb', 'u'), 'Recolor failed — check your connection and try again.'],
    ['moveArea', () => moveArea('a1', 'up'), 'Reorder failed — check your connection and try again.'],
    ['setAreaLead', () => setAreaLead('det-1', 'a1', 'DS', null), 'Set area lead failed — check your connection and try again.'],
  ]
  it.each(SIBLINGS)('%s: an exception → the fixed sentence, raw text absent, no uncertain flag', async (_n, call, expected) => {
    h.clientThrow = new Error('relation "inspection_quadrants" does not exist')
    const res = await call()
    expect(res).toEqual({ error: expected })
    expect(JSON.stringify(res)).not.toContain('inspection_quadrants')
  })
  it.each(SIBLINGS)('%s: requireAdmin\'s denial → the permission sentence', async (_n, call) => {
    h.adminThrow = new Error('Forbidden: admin role required')
    expect(await call()).toEqual({ error: DENIED })
  })
})
