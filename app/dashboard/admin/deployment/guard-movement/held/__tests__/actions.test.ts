import { beforeEach, describe, expect, it, vi } from 'vitest'

// Held movements (#212): clearing a hold is a super-admin write. Failure caught: an admin who is not a super admin (or a blank note) reaching the
// RPC, or a database refusal showing its own text.

const mocks = vi.hoisted(() => ({
  editGate: vi.fn(),
  rpc: vi.fn(),
  version: vi.fn(),
  audit: vi.fn(async (_e: unknown) => undefined),
  revalidate: vi.fn(),
  gate: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidate }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: mocks.editGate }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: mocks.gate,
  rateLimitError: (_r: unknown, _n: string) => ({ error: 'rate_limit_exceeded', message: 'Too fast', retryAfter: 5 }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: mocks.audit,
  AUDIT_ACTIONS: { movement: { held_clear: 'guard_movement.held_clear' } },
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({
    rpc: mocks.rpc,
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: mocks.version }) }) }),
  }),
}))

import { clearHeldMovement } from '../actions'
import { HELD_CLEAR_FAILED_MESSAGE, HELD_CLEAR_UNCERTAIN_MESSAGE, HELD_MOVEMENT_CHANGED_MESSAGE, HELD_NOTE_REQUIRED_MESSAGE } from '@/lib/movements/held-movements'

const ID = '11111111-1111-4111-8111-111111111111'
const V = '2026-12-11T01:00:00.000Z'
const asSuper = () => mocks.editGate.mockResolvedValue({ ok: true, access: { isSuperAdmin: true, userId: 'u-1' } })

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  mocks.gate.mockResolvedValue({ allowed: true })
  mocks.rpc.mockResolvedValue({ data: { status: 'cleared' }, error: null })
  mocks.version.mockResolvedValue({ data: { updated_at: V }, error: null })
})

describe('clearHeldMovement', () => {
  it('super admin: calls the RPC with the trimmed note, audits, revalidates and returns ok', async () => {
    asSuper()
    const r = await clearHeldMovement(ID, '  checked the paper record  ', V)
    expect(mocks.rpc).toHaveBeenCalledWith('gm_clear_untrusted_movement', { p_id: ID, p_note: 'checked the paper record' })
    expect(r).toEqual({ ok: true, data: { status: 'cleared' } })
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'guard_movement.held_clear', resourceId: ID }))
    expect(mocks.revalidate).toHaveBeenCalledWith('/dashboard/admin/deployment/guard-movement/held')
  })

  it('an admin who is not a super admin is refused (throws) and the RPC is never called', async () => {
    mocks.editGate.mockResolvedValue({ ok: true, access: { isSuperAdmin: false, userId: 'u-2' } })
    await expect(clearHeldMovement(ID, 'a note', V)).rejects.toThrow()
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a failed Deployment edit gate throws and the RPC is never called', async () => {
    mocks.editGate.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    await expect(clearHeldMovement(ID, 'a note', V)).rejects.toThrow('Read-only access')
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a blank note is refused before the RPC', async () => {
    asSuper()
    expect(await clearHeldMovement(ID, '   ', V)).toEqual({ error: HELD_NOTE_REQUIRED_MESSAGE })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a database error returns the fixed text, never the database message', async () => {
    asSuper()
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'permission denied for table gm_untrusted_movements' } })
    const r = await clearHeldMovement(ID, 'a note', V)
    expect(r).toEqual({ error: HELD_CLEAR_FAILED_MESSAGE })
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  // Failure caught: a committed clear whose reply was lost reported as "nothing was changed", so the list kept showing a cleared hold.
  it.each([
    ['a status-0 transport error', { data: null, error: { code: 'PGRST000', message: 'fetch failed' }, status: 0 }],
    ['a connection-class code', { data: null, error: { code: '08006', message: 'connection failure' }, status: 503 }],
    ['an error with no code', { data: null, error: { message: 'TypeError: fetch failed' }, status: 0 }],
    ['no error and no data', { data: null, error: null, status: 0 }],
  ])('%s is outcome-unknown, never "nothing changed"', async (_n, reply) => {
    asSuper()
    mocks.rpc.mockResolvedValue(reply)
    const r = await clearHeldMovement(ID, 'a note', V)
    expect(r).toEqual({ error: HELD_CLEAR_UNCERTAIN_MESSAGE, uncertain: true })
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  // Failure caught: a movement edited after the page loaded (store, date, type) being released on the strength of the old review.
  it('a movement changed since the page loaded is refused and the RPC is never called', async () => {
    asSuper()
    mocks.version.mockResolvedValue({ data: { updated_at: '2026-12-11T02:00:00+00:00' }, error: null })
    expect(await clearHeldMovement(ID, 'a note', V)).toEqual({ error: HELD_MOVEMENT_CHANGED_MESSAGE, uncertain: true })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('the same version, in another timestamp format, is cleared', async () => {
    asSuper()
    mocks.version.mockResolvedValue({ data: { updated_at: '2026-12-11T09:00:00+08:00' }, error: null })
    expect(await clearHeldMovement(ID, 'a note', V)).toEqual({ ok: true, data: { status: 'cleared' } })
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
  })

  it.each([['', 'no version was read on the page'], ['not a date', 'an unparseable version']])('%j (%s) is refused, RPC not called', async (v) => {
    asSuper()
    expect(await clearHeldMovement(ID, 'a note', v)).toEqual({ error: HELD_MOVEMENT_CHANGED_MESSAGE, uncertain: true })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a movement that is gone or unreadable is refused, RPC not called', async () => {
    asSuper()
    mocks.version.mockResolvedValue({ data: null, error: null })
    expect(await clearHeldMovement(ID, 'a note', V)).toEqual({ error: HELD_MOVEMENT_CHANGED_MESSAGE, uncertain: true })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a version read that fails: a definite refusal is plain failed, a lost reply is outcome-unknown; RPC not called', async () => {
    asSuper()
    mocks.version.mockResolvedValueOnce({ data: null, error: { code: '42501', message: 'denied' }, status: 403 })
    expect(await clearHeldMovement(ID, 'a note', V)).toEqual({ error: HELD_CLEAR_FAILED_MESSAGE })
    mocks.version.mockResolvedValueOnce({ data: null, error: { code: 'PGRST000', message: 'x' }, status: 0 })
    expect(await clearHeldMovement(ID, 'a note', V)).toEqual({ error: HELD_CLEAR_UNCERTAIN_MESSAGE, uncertain: true })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it("'not_listed' (already cleared) is ok, with no audit row", async () => {
    asSuper()
    mocks.rpc.mockResolvedValue({ data: { status: 'not_listed' }, error: null })
    expect(await clearHeldMovement(ID, 'a note', V)).toEqual({ ok: true, data: { status: 'not_listed' } })
    expect(mocks.audit).not.toHaveBeenCalled()
  })
})
