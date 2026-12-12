import { beforeEach, describe, expect, it, vi } from 'vitest'

// submitMovement({ revalidate }) — the opt-out for callers that router.refresh()
// on success. Default runs both revalidatePath calls; false skips them and is
// forwarded to the nested RBTD transitionMovement. An admin filing goes through
// ONE rpc('gm_file_movement') call (#1623 PR 4), so the fake client answers that
// rpc with a committed reply instead of a movement insert.

const m = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  transitionMovement: vi.fn(),
  rpc: vi.fn(),
  openRbtd: null as { id: string } | null,
}))

vi.mock('next/cache', () => ({ revalidatePath: m.revalidatePath }))

function makeSupabase() {
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
    storage: { from: () => ({ upload: async () => ({ error: null }), getPublicUrl: () => ({ data: null }) }) },
    rpc: (fn: string, args: Record<string, unknown>) => {
      // The licence duty-block pre-check (licence_posting_precheck) is a separate, read-only call: answered here with "not blocked" and kept out of the
    // call log, so every "exactly one rpc" assertion below still describes the FILING call.
      if (fn === 'licence_posting_precheck') return Promise.resolve({ data: { mode: 'report', posting: true, state: 'valid', licence_expiry_date: null, can_override: false }, error: null, status: 200 })
      return m.rpc(fn, args)
    },
    from(table: string) {
      let selectedCols = ''
      const q: Record<string, unknown> = {
        select: (cols?: string) => { selectedCols = cols ?? ''; return q },
        eq: () => q,
        order: () => q,
        limit: () => q,
        maybeSingle: async () => {
          if (table === 'employees') return { data: { status: 'on_duty', detachment_id: 'det-0' } }
          if (table === 'guard_movement_reports' && selectedCols === 'id') return { data: m.openRbtd }
          return { data: null }
        },
        then: (resolve: (v: unknown) => unknown) => resolve({ data: null, error: null }),
      }
      return q
    },
  }
}

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeSupabase() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ rpc: async () => ({ data: false, error: null }) }),
}))
vi.mock('@/lib/movements/payload', () => ({
  parseMovementPayload: (fd: FormData) => ({
    ok: true,
    payload: {
      movement_type: String(fd.get('movementType')),
      detachment_id: 'det-1',
      guard_id: 'guard-1',
      effective_date: '2026-10-01',
    },
    attachments: [],
  }),
  uploadAttachment: vi.fn(),
}))
vi.mock('@/lib/movements/duplicate', () => ({
  findDuplicateMovement: async () => null,
  DUP_AUTOFLAG_NOTES: 'dup',
}))
vi.mock('@/lib/audit-log', () => ({
  AUDIT_ACTIONS: { movement: { create: 'movement.create' } },
  logAuditEvent: async () => undefined,
}))
// The real module (statusForMovement, the message constants and classifier file-movement.ts imports); only the writer is replaced.
vi.mock('@/lib/movements/status-transitions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/movements/status-transitions')>()),
  transitionMovement: m.transitionMovement,
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true, access: { isAdmin: true } }),
}))
vi.mock('@/lib/movements/notifications', () => ({ fireMovementNotification: vi.fn() }))
vi.mock('@/lib/movements/links', () => ({ getPendingRbtdForGuard: async () => ({ ok: true, rbtd: null }), isOneOpenRbtdViolation: () => false }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => new Error('limited'),
}))
vi.mock('@/lib/training/retro-admin', () => ({
  getAssignmentTrainingWarnings: async () => new Map(),
}))

import { submitMovement } from '@/lib/movements/submit'

const PATHS = [
  '/dashboard/admin/deployment/guard-movement',
  '/dashboard/supervisors-portal/roster',
]

function form(type: string) {
  const fd = new FormData()
  fd.set('movementType', type)
  fd.set('photo_urls', '[]')
  return fd
}

beforeEach(() => {
  m.revalidatePath.mockReset()
  m.transitionMovement.mockReset()
  m.transitionMovement.mockResolvedValue({ ok: true })
  m.rpc.mockReset()
  m.rpc.mockResolvedValue({ data: { status: 'committed', id: 'mov-1', duplicate_of: null, applied: true }, error: null, status: 200 })
  m.openRbtd = null
})

describe('submitMovement revalidate option', () => {
  it('default: revalidates exactly the guard-movement and roster paths', async () => {
    const res = await submitMovement(form('on_sick_leave'), { audience: 'admin' })
    expect(res).toMatchObject({ ok: true, id: 'mov-1' })
    expect(m.rpc).toHaveBeenCalledTimes(1)
    expect(m.rpc.mock.calls[0][0]).toBe('gm_file_movement')
    expect(m.revalidatePath.mock.calls.map(c => c[0])).toEqual(PATHS)
  })

  it('a filing that is not committed revalidates nothing', async () => {
    m.rpc.mockResolvedValue({ data: { status: 'conflict', current_status: 'on_leave' }, error: null, status: 200 })
    const res = await submitMovement(form('on_sick_leave'), { audience: 'admin' })
    expect(res).toMatchObject({ ok: false })
    expect(m.revalidatePath).not.toHaveBeenCalled()
    expect(m.transitionMovement).not.toHaveBeenCalled()
  })

  it('revalidate:false skips revalidatePath', async () => {
    const res = await submitMovement(form('on_sick_leave'), { audience: 'admin', revalidate: false })
    expect(res).toMatchObject({ ok: true, id: 'mov-1' })
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('forwards revalidate:false to the nested RBTD transition', async () => {
    m.openRbtd = { id: 'rbtd-1' }
    const res = await submitMovement(form('assignment_order'), { audience: 'admin', revalidate: false })
    expect(res).toMatchObject({ ok: true, id: 'mov-1' })
    expect(m.transitionMovement).toHaveBeenCalledTimes(1)
    expect(m.transitionMovement.mock.calls[0][0]).toMatchObject({
      movementId: 'rbtd-1',
      fromStatus: 'approved_back_to_duty',
      toStatus: 'back_to_duty',
      resultingMovementId: 'mov-1',
      revalidate: false,
    })
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('omitted revalidate is passed through unchanged (undefined) to the RBTD transition', async () => {
    m.openRbtd = { id: 'rbtd-1' }
    const res = await submitMovement(form('assignment_order'), { audience: 'admin' })
    expect(res).toMatchObject({ ok: true, id: 'mov-1' })
    expect(m.transitionMovement).toHaveBeenCalledTimes(1)
    const arg = m.transitionMovement.mock.calls[0][0]
    expect('revalidate' in arg).toBe(true)
    expect(arg.revalidate).toBeUndefined()
    expect(m.revalidatePath.mock.calls.map(c => c[0])).toEqual(PATHS)
  })
})
