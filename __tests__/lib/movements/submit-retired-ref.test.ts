import { describe, expect, it, vi } from 'vitest'

// Part R: a movement filing can be refused with EW410 (an attachment / photo object the nightly cleanup already retired). Both ways
// submitMovement writes guard_movement_reports must carry the fixed sentence, not the exception text: the gm_file_movement RPC (an
// admin filing whose type flips the guard's status) and the direct INSERT (every other filing).

const statusFor = vi.hoisted(() => ({ value: 'on_duty' as string | null }))
const rpcCalls = vi.hoisted(() => ({ n: 0 }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
    rpc: async (fn: string) => {
      // The licence duty-block pre-check (licence_posting_precheck) is a separate, read-only call: answered here with "not blocked" and kept out of the
    // call log, so every "exactly one rpc" assertion below still describes the FILING call.
      if (fn === 'licence_posting_precheck') return { data: { mode: 'report', posting: true, state: 'valid', licence_expiry_date: null, can_override: false }, error: null, status: 200 }
      rpcCalls.n++
      return { data: null, error: { code: 'EW410', message: 'storage_ref_retired' }, status: 400 }
    },
    storage: { from: () => ({ upload: async () => ({ error: null }), getPublicUrl: () => ({ data: null }) }) },
    from() {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'insert', 'update', 'eq', 'order', 'limit']) q[m] = () => q
      q.maybeSingle = async () => ({ data: null })
      q.single = async () => ({ data: null, error: { code: 'EW410', message: 'storage_ref_retired' } })
      return q
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => ({ data: false, error: null }) }) }))
vi.mock('@/lib/movements/payload', () => ({
  parseMovementPayload: (fd: FormData) => ({
    ok: true,
    payload: { movement_type: String(fd.get('movementType')), detachment_id: 'det-1', guard_id: 'guard-1', effective_date: '2026-10-01' },
    attachments: [],
  }),
  uploadAttachment: vi.fn(),
}))
vi.mock('@/lib/movements/duplicate', () => ({ findDuplicateMovement: async () => null, DUP_AUTOFLAG_NOTES: 'dup' }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { movement: { create: 'movement.create' } }, logAuditEvent: async () => undefined }))
// The real module stays (lib/movements/file-movement.ts maps the RPC reply with its isDefiniteDbRejection / messages); only the
// status lookup and the transition are replaced.
vi.mock('@/lib/movements/status-transitions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/movements/status-transitions')>()),
  statusForMovement: () => statusFor.value,
  transitionMovement: vi.fn(),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true, access: { isAdmin: true } }) }))
vi.mock('@/lib/movements/notifications', () => ({ fireMovementNotification: vi.fn() }))
vi.mock('@/lib/movements/links', () => ({ getPendingRbtdForGuard: async () => ({ ok: true, rbtd: null }), isOneOpenRbtdViolation: () => false }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => new Error('limited') }))
vi.mock('@/lib/training/retro-admin', () => ({ getAssignmentTrainingWarnings: async () => new Map() }))

import { submitMovement } from '@/lib/movements/submit'

const RETIRED = 'This photo was removed before the report was saved. Please take the photo again.'
const file = async () => {
  const fd = new FormData()
  fd.set('movementType', 'on_sick_leave')
  fd.set('photo_urls', '[]')
  return submitMovement(fd, { audience: 'admin' })
}

describe('submitMovement — retired attachment reference', () => {
  it('EW410 from the gm_file_movement RPC -> { ok: false, error: <fixed sentence> }', async () => {
    statusFor.value = 'on_duty'
    rpcCalls.n = 0
    expect(await file()).toEqual({ ok: false, error: RETIRED })
    expect(rpcCalls.n).toBe(1)
  })

  it('EW410 from the gm_submit_movement RPC (the plain pending-row path) -> { ok: false, error: <fixed sentence> }', async () => {
    statusFor.value = null // no status flip -> gm_submit_movement (since #2900 PR 6 the pending row is written by the database, not by a direct INSERT)
    rpcCalls.n = 0
    expect(await file()).toEqual({ ok: false, error: RETIRED })
    expect(rpcCalls.n).toBe(1)
  })
})
