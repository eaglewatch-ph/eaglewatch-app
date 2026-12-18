import { beforeEach, describe, expect, it, vi } from 'vitest'

// Held movements (#212): clearing a hold is a super-admin write. Failure caught: an admin who is not a super admin (or a blank note) reaching the
// RPC, or a database refusal showing its own text.

const mocks = vi.hoisted(() => ({
  editGate: vi.fn(),
  rpc: vi.fn(),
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
  readClientHints: async () => ({ ip: '203.0.113.9', userAgent: 'test-agent' }),
  AUDIT_ACTIONS: { movement: { held_clear: 'guard_movement.held_clear' } },
}))  // the clear RPC writes its own audit row (#252): the action must never audit app-side
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc: mocks.rpc }) }))

import { clearHeldMovement } from '../actions'
import { HELD_CLEAR_FAILED_MESSAGE, HELD_CLEAR_UNCERTAIN_MESSAGE, HELD_MOVEMENT_CHANGED_MESSAGE, HELD_NOTE_REQUIRED_MESSAGE } from '@/lib/movements/held-movements'

const ID = '11111111-1111-4111-8111-111111111111'
const V = 7
const asSuper = () => mocks.editGate.mockResolvedValue({ ok: true, access: { isSuperAdmin: true, userId: 'u-1' } })

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  mocks.gate.mockResolvedValue({ allowed: true })
  mocks.rpc.mockResolvedValue({ data: { status: 'cleared' }, error: null })
})

describe('clearHeldMovement', () => {
  it('super admin: calls the RPC with the trimmed note, revalidates and returns ok, and does not audit app-side (the RPC writes the row, #252)', async () => {
    asSuper()
    const r = await clearHeldMovement(ID, '  checked the paper record  ', V)
    expect(mocks.rpc).toHaveBeenCalledWith('gm_clear_untrusted_movement', { p_id: ID, p_note: 'checked the paper record', p_expected_rev: V, p_audit: { ip: '203.0.113.9', user_agent: 'test-agent' } })
    expect(r).toEqual({ ok: true, data: { status: 'cleared' } })
    expect(mocks.audit).not.toHaveBeenCalled()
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
  // The database decides under a row lock; the action only passes the version (the movement's rev, as the page read it) through and reports 'changed'.
  it("the database answering 'changed' is refused with the reload text, uncertain so the list is re-read, and nothing is audited", async () => {
    asSuper()
    mocks.rpc.mockResolvedValue({ data: { status: 'changed' }, error: null })
    expect(await clearHeldMovement(ID, 'a note', V)).toEqual({ error: HELD_MOVEMENT_CHANGED_MESSAGE, uncertain: true })
    expect(mocks.rpc).toHaveBeenCalledWith('gm_clear_untrusted_movement', { p_id: ID, p_note: 'a note', p_expected_rev: V, p_audit: { ip: '203.0.113.9', user_agent: 'test-agent' } })
    expect(mocks.audit).not.toHaveBeenCalled()
    expect(mocks.revalidate).not.toHaveBeenCalled()
  })

  it.each([[null, 'no version was read on the page'], [0, 'a version that was never stamped'], [1.5, 'not a whole number'], [Number.NaN, 'not a number']])('%j (%s) is refused, RPC not called', async (v: number | null, _why: string) => {
    asSuper()
    expect(await clearHeldMovement(ID, 'a note', v)).toEqual({ error: HELD_MOVEMENT_CHANGED_MESSAGE, uncertain: true })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it("'not_listed' (already cleared) is ok, with no audit row", async () => {
    asSuper()
    mocks.rpc.mockResolvedValue({ data: { status: 'not_listed' }, error: null })
    expect(await clearHeldMovement(ID, 'a note', V)).toEqual({ ok: true, data: { status: 'not_listed' } })
    expect(mocks.audit).not.toHaveBeenCalled()
  })
})
