import { describe, expect, it, vi, beforeEach } from 'vitest'

// replaceRoundWindows carries the round_windows_rev it loaded (p_expected_rev). A stale save comes back
// as the typed { error, stale: true }, mapped by SQLSTATE (EWT01) and never by the message text.
const h = vi.hoisted(() => ({ rpc: vi.fn(), breadcrumb: vi.fn(), adminThrow: null as unknown, clientThrow: null as unknown }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => { if (h.adminThrow) throw h.adminThrow; return {} }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: { post_inspections: { round_window_change: 'rw' } },
}))
vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: (...a: unknown[]) => h.breadcrumb(...a) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => { if (h.clientThrow) throw h.clientThrow; return { rpc: h.rpc } },
}))

import { replaceRoundWindows } from '../actions'

const W = [{ round_no: 1, start_time: '08:00', end_time: '10:00' }]

beforeEach(() => { h.rpc.mockReset(); h.breadcrumb.mockReset(); h.adminThrow = null; h.clientThrow = null })

describe('replaceRoundWindows concurrency token', () => {
  it('passes p_expected_rev and succeeds, returning the RPC\'s new rev', async () => {
    h.rpc.mockResolvedValue({ data: 8, error: null })
    expect(await replaceRoundWindows('det-1', 'DS', W, 7)).toEqual({ ok: true, rev: 8 })
    expect(h.rpc).toHaveBeenCalledWith('replace_inspection_round_windows', expect.objectContaining({
      p_detachment_id: 'det-1', p_shift: 'DS', p_expected_rev: 7,
    }))
  })

  it('a bigint-as-string rev is converted; an unusable rev is left off', async () => {
    h.rpc.mockResolvedValue({ data: '9', error: null })
    expect(await replaceRoundWindows('det-1', 'DS', W, 8)).toEqual({ ok: true, rev: 9 })
    h.rpc.mockResolvedValue({ data: null, error: null })
    expect(await replaceRoundWindows('det-1', 'DS', W, 8)).toEqual({ ok: true })
    h.rpc.mockResolvedValue({ data: '99999999999999999999', error: null })
    expect(await replaceRoundWindows('det-1', 'DS', W, 8)).toEqual({ ok: true })
  })

  it('EWT01 → typed stale (by SQLSTATE, whatever the message)', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: 'EWT01', message: 'anything' } })
    expect(await replaceRoundWindows('det-1', 'DS', W, 7)).toEqual({
      error: 'Another admin edited these round windows. Your view has been refreshed — check and save again.',
      stale: true,
    })
  })

  it('a stale-sounding message without EWT01 is NOT stale', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'round windows changed since they were loaded' } })
    expect((await replaceRoundWindows('det-1', 'DS', W, 7)).stale).toBeUndefined()
  })

  it('P0002 → save General settings first', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: 'P0002', message: 'x' } })
    expect(await replaceRoundWindows('det-1', 'DS', W, 0)).toEqual({
      error: 'Save the General settings for this detachment first, then add round windows.',
    })
  })

  it.each([-1, 1.5, Number.NaN])('a bad expectedRev (%s) is refused without calling the RPC', async (rev) => {
    expect((await replaceRoundWindows('det-1', 'DS', W, rev)).error).toBe('Reload the page and try again.')
    expect(h.rpc).not.toHaveBeenCalled()
  })

  const REFUSED = 'Could not save the round windows — try again.'
  const UNCERTAIN = 'Save failed — check your connection and try again. It may already be saved.'
  const FAILED = 'Save failed — check your connection and try again.'
  const crumb = (category: string, message: string) => ({ category, message, level: 'warning' })

  it('a definite database refusal is redacted to a fixed sentence (raw text never returned), no uncertain flag, code-only breadcrumb', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: '22P02', message: 'invalid input syntax for type time: "25:99"' }, status: 400 })
    const res = await replaceRoundWindows('det-1', 'DS', W, 7)
    expect(res).toEqual({ error: REFUSED })
    expect(res).not.toHaveProperty('uncertain')
    expect(h.breadcrumb).toHaveBeenCalledWith(crumb('db.error.redacted', '22P02'))
  })
  it('a deliberate P0001 raise keeps its message, is not stale, not uncertain', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'Round 3 overlaps round 2.' }, status: 400 })
    const res = await replaceRoundWindows('det-1', 'DS', W, 7)
    expect(res).toEqual({ error: 'Round 3 overlaps round 2.' })
  })
  it.each([
    ['a network failure (status 0, empty code)', { code: '', message: 'TypeError: Failed to fetch' }, 0, 'unknown'],
    ['a 5xx with no code', { message: 'upstream request timeout' }, 504, 'unknown'],
    ['a connection-class code (08006)', { code: '08006', message: 'connection failure' }, 503, '08006'],
    ['a server-shutdown code (57P01)', { code: '57P01', message: 'terminating connection due to administrator command' }, 503, '57P01'],
    ['a PostgREST cannot-reach code (PGRST000)', { code: 'PGRST000', message: 'Could not connect with the database' }, 503, 'PGRST000'],
  ])('%s → UNCERTAIN: maybe-saved sentence + uncertain:true, raw absent, not stale, action.uncertain breadcrumb carries the code', async (_n, error, status, code) => {
    h.rpc.mockResolvedValue({ data: null, error, status })
    const res = await replaceRoundWindows('det-1', 'DS', W, 7)
    expect(res).toEqual({ error: UNCERTAIN, uncertain: true })
    expect(JSON.stringify(res)).not.toContain(error.message)
    expect(res.stale).toBeUndefined()
    expect(h.breadcrumb).toHaveBeenCalledTimes(1)
    expect(h.breadcrumb).toHaveBeenCalledWith(crumb('action.uncertain', code))   // the code only, never the raw message
  })
  it('EWT01 and P0002 keep their own sentences and leave no redaction / uncertain breadcrumb', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: 'EWT01', message: 'anything' }, status: 409 })
    await replaceRoundWindows('det-1', 'DS', W, 7)
    h.rpc.mockResolvedValue({ data: null, error: { code: 'P0002', message: 'x' }, status: 404 })
    await replaceRoundWindows('det-1', 'DS', W, 7)
    expect(h.breadcrumb).not.toHaveBeenCalled()
  })

  // R7 — exceptions inside the action
  it('requireAdmin throwing "Forbidden: admin role required" → the permission sentence, RPC never called', async () => {
    h.adminThrow = new Error('Forbidden: admin role required')
    expect(await replaceRoundWindows('det-1', 'DS', W, 7)).toEqual({ error: "You don't have permission to do that." })
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('a NEXT_REDIRECT is rethrown', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    h.adminThrow = redirect
    await expect(replaceRoundWindows('det-1', 'DS', W, 7)).rejects.toBe(redirect)
  })
  it('thrown BEFORE the RPC is issued (the client factory) → fixed sentence, no uncertain flag, raw absent, RPC never called', async () => {
    h.clientThrow = new Error('connect ECONNREFUSED 10.0.0.5:5432')
    const res = await replaceRoundWindows('det-1', 'DS', W, 7)
    expect(res).toEqual({ error: FAILED })
    expect(res).not.toHaveProperty('uncertain')
    expect(JSON.stringify(res)).not.toContain('ECONNREFUSED')
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('thrown AT the RPC (the request rejects) → UNCERTAIN', async () => {
    h.rpc.mockRejectedValue(new Error('socket hang up'))
    expect(await replaceRoundWindows('det-1', 'DS', W, 7)).toEqual({ error: UNCERTAIN, uncertain: true })
    expect(h.breadcrumb).toHaveBeenCalledWith(crumb('action.threw', 'after-write'))
  })
})
