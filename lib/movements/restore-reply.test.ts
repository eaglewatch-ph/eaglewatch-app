// The reply reader for the atomic "put the guard back after a request revert" RPCs (#1778). (gm_return_borrowed's reply has its own
// reader, return-borrowed.ts; its cases moved to return-borrowed.test.ts when the second parser was folded in.) Same precedence as the other mappers: the CODE before the HTTP status, a
// transport failure (status 0) is never trusted, anything unrecognisable is unknown (it may have committed).
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/movements/duplicate', () => ({ findDuplicateMovement: async () => null, DUP_AUTOFLAG_NOTES: 'dup' }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { movement: { review: 'movement.review' } }, logAuditEvent: vi.fn() }))
vi.mock('@/lib/movements/notifications', () => ({ fireFilerMovementNotification: vi.fn(), movementNotificationEventForEdge: () => null }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { mapRestoreReply } from './restore-reply'

const ok = (data: unknown) => mapRestoreReply({ data, error: null, status: 200 })

describe('mapRestoreReply', () => {
  it('done, with and without the unassign marker', () => {
    expect(ok({ status: 'restored' })).toEqual({ kind: 'done', unassigned: null, movementKept: false })
    // R1-F1: the RPC kept the movement an AWOL case / arrival escalation still references
    expect(ok({ status: 'restored', movement_kept: 'mv-1' })).toEqual({ kind: 'done', unassigned: null, movementKept: true })
    // #2900 PR 4 R1-F2: a dead (cancelled / un-applied) movement is released, not kept: no "delete it by hand" warning
    expect(ok({ status: 'restored', movement_released: 'mv-1' })).toEqual({ kind: 'done', unassigned: null, movementKept: false, released: true })
    expect(ok({ status: 'restored', store_closed_unassigned: 'd-1' })).toEqual({ kind: 'done', unassigned: 'd-1', movementKept: false })
  })
  // #3116 R3: the status the undo wrote rides the reply; a missing / non-string one is left out (the reassign step then fails closed)
  it('done carries restored_status when the RPC names it, never a guess', () => {
    expect(ok({ status: 'restored', restored_status: 'on_vacation_leave' })).toEqual({ kind: 'done', unassigned: null, movementKept: false, restoredStatus: 'on_vacation_leave' })
    expect(ok({ status: 'restored', restored_status: 7 })).toEqual({ kind: 'done', unassigned: null, movementKept: false })
  })
  it('a gm_return_borrowed body ("returned" / "already_returned" / "not_borrowed") is not a restore reply', () => {
    for (const status of ['returned', 'already_returned', 'not_borrowed']) {
      expect(ok({ status }), status).toEqual({ kind: 'unknown', code: null })
    }
  })
  it('guard_out is a restore reply: nothing was written to the guard', () => {
    expect(ok({ status: 'guard_out', current_status: 'resigned' })).toEqual({ kind: 'guard_out' })
  })
  it('store_closed carries the store', () => {
    expect(ok({ status: 'conflict', reason: 'store_closed', detachment_id: 'd', detachment_name: 'Alpha', end_date: '2026-10-31' })).toEqual({
      kind: 'store_closed', detachmentId: 'd', detachmentName: 'Alpha', endDate: '2026-10-31',
    })
  })
  it('link_unproven / link_ambiguous (gm_revert_request_bound) are one refusal kind, never unknown and never a success', () => {
    expect(ok({ status: 'conflict', reason: 'link_unproven' })).toEqual({ kind: 'link_unproven' })
    expect(ok({ status: 'conflict', reason: 'link_ambiguous' })).toEqual({ kind: 'link_unproven' })
  })
  it('a bare conflict is unknown, never a success', () => {
    expect(ok({ status: 'conflict' })).toEqual({ kind: 'unknown', code: null })
  })
  it('errors: rolled-back codes are busy at any status, a coded 4xx is refused, the rest unknown', () => {
    const e = (code: string | undefined, status: number) => mapRestoreReply({ data: null, error: { code, message: 'sql' }, status })
    expect(e('55P03', 500)).toEqual({ kind: 'busy', code: '55P03' })
    expect(e('40P01', 409)).toEqual({ kind: 'busy', code: '40P01' })
    expect(e('P0002', 400)).toEqual({ kind: 'refused', code: 'P0002' })
    expect(e('42501', 403)).toEqual({ kind: 'refused', code: '42501' })
    expect(e('55P03', 0)).toEqual({ kind: 'unknown', code: '55P03' })
    expect(e(undefined, 502)).toEqual({ kind: 'unknown', code: null })
  })
  it('55000 (changed during the call) is a refusal at the real 5xx PostgREST answers (class 55), never unknown; status 0 stays unknown', () => {
    const e = (status: number) => mapRestoreReply({ data: null, error: { code: '55000', message: 'sql' }, status })
    expect(e(500)).toEqual({ kind: 'refused', code: '55000' })
    expect(e(503)).toEqual({ kind: 'refused', code: '55000' })
    expect(e(400)).toEqual({ kind: 'refused', code: '55000' })
    expect(e(0)).toEqual({ kind: 'unknown', code: '55000' })
  })
  it('no error but status 0 is unknown whatever the body says', () => {
    expect(mapRestoreReply({ data: { status: 'restored' }, error: null, status: 0 })).toEqual({ kind: 'unknown', code: null })
  })
})
