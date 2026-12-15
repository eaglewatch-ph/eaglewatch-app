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
  AUDIT_ACTIONS: { movement: { held_clear: 'guard_movement.held_clear' } },
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc: mocks.rpc }) }))

import { clearHeldMovement } from '../actions'
import { HELD_CLEAR_FAILED_MESSAGE, HELD_NOTE_REQUIRED_MESSAGE } from '@/lib/movements/held-movements'

const ID = '11111111-1111-4111-8111-111111111111'
const asSuper = () => mocks.editGate.mockResolvedValue({ ok: true, access: { isSuperAdmin: true, userId: 'u-1' } })

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  mocks.gate.mockResolvedValue({ allowed: true })
  mocks.rpc.mockResolvedValue({ data: { status: 'cleared' }, error: null })
})

describe('clearHeldMovement', () => {
  it('super admin: calls the RPC with the trimmed note, audits, revalidates and returns ok', async () => {
    asSuper()
    const r = await clearHeldMovement(ID, '  checked the paper record  ')
    expect(mocks.rpc).toHaveBeenCalledWith('gm_clear_untrusted_movement', { p_id: ID, p_note: 'checked the paper record' })
    expect(r).toEqual({ ok: true, data: { status: 'cleared' } })
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'guard_movement.held_clear', resourceId: ID }))
    expect(mocks.revalidate).toHaveBeenCalledWith('/dashboard/admin/deployment/guard-movement/held')
  })

  it('an admin who is not a super admin is refused (throws) and the RPC is never called', async () => {
    mocks.editGate.mockResolvedValue({ ok: true, access: { isSuperAdmin: false, userId: 'u-2' } })
    await expect(clearHeldMovement(ID, 'a note')).rejects.toThrow()
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a failed Deployment edit gate throws and the RPC is never called', async () => {
    mocks.editGate.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    await expect(clearHeldMovement(ID, 'a note')).rejects.toThrow('Read-only access')
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a blank note is refused before the RPC', async () => {
    asSuper()
    expect(await clearHeldMovement(ID, '   ')).toEqual({ error: HELD_NOTE_REQUIRED_MESSAGE })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a database error returns the fixed text, never the database message', async () => {
    asSuper()
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'permission denied for table gm_untrusted_movements' } })
    const r = await clearHeldMovement(ID, 'a note')
    expect(r).toEqual({ error: HELD_CLEAR_FAILED_MESSAGE })
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it("'not_listed' (already cleared) is ok, with no audit row", async () => {
    asSuper()
    mocks.rpc.mockResolvedValue({ data: { status: 'not_listed' }, error: null })
    expect(await clearHeldMovement(ID, 'a note')).toEqual({ ok: true, data: { status: 'not_listed' } })
    expect(mocks.audit).not.toHaveBeenCalled()
  })
})
