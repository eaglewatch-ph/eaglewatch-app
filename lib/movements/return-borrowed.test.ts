// gm_return_borrowed (PR 4b B): the pure half of the atomic "Return now". `mapReturnBorrowedResult` reads the reply; the owner's
// D1 / D2 sentences are pinned character for character (straight apostrophe in "Couldn't"). The database's own text never reaches
// a user (h34), and only a `unknown` outcome may have committed.
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/movements/duplicate', () => ({ findDuplicateMovement: async () => null, DUP_AUTOFLAG_NOTES: 'dup' }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { movement: { review: 'movement.review' } }, logAuditEvent: vi.fn(async () => undefined) }))
vi.mock('@/lib/movements/notifications', () => ({ fireFilerMovementNotification: vi.fn(), movementNotificationEventForEdge: () => null }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { COMMIT_REFUSED_MESSAGE, GUARD_RECORD_BUSY_MESSAGE, GUARD_RECORD_NOT_UPDATED_MESSAGE } from './status-transitions'
import { RELIEF_OTHER_LOAN_MESSAGE as RELIEF_FROM_FILE_MOVEMENT } from './file-movement'
import {
  mapReturnBorrowedResult,
  NOT_ACTIVE_LOAN_MESSAGE,
  RELIEF_OTHER_LOAN_MESSAGE,
  RETURN_OUTCOME_UNKNOWN_MESSAGE,
  RETURN_TWO_LOANS_MESSAGE,
  returnBorrowedViaRpc,
  returnManyLoansMessage,
  STAMPED_NOTICE,
} from './return-borrowed'

const GUARD = '33333333-3333-4333-8333-333333333333'
const DET = '44444444-4444-4444-8444-444444444444'
const LOAN = '55555555-5555-4555-8555-555555555555'
const SECRET = 'relation "guard_movement_reports" violates constraint secret_sql_text'

const map = (data: unknown, error: { code?: unknown; message?: unknown } | null = null, status: number | null | undefined = 200) =>
  mapReturnBorrowedResult({ data, error, status })
const unknown = { kind: 'unknown', message: RETURN_OUTCOME_UNKNOWN_MESSAGE, code: null }

describe('message constants (owner D1 / D2 and O23 / O24, byte-exact)', () => {
  it('RETURN_OUTCOME_UNKNOWN_MESSAGE', () => {
    expect(RETURN_OUTCOME_UNKNOWN_MESSAGE).toBe("Couldn't confirm the return. Refresh: if the loan is still listed, press Return again.")
  })
  it('RETURN_TWO_LOANS_MESSAGE', () => {
    expect(RETURN_TWO_LOANS_MESSAGE).toBe('This guard has two active loans. Cancel the wrong one, then return the other.')
  })
  it('STAMPED_NOTICE', () => {
    expect(STAMPED_NOTICE).toBe('Loan closed. The guard was not moved: check their placement.')
  })
  it('RELIEF_OTHER_LOAN_MESSAGE (also exported by file-movement.ts, which cannot import this file: cycle)', () => {
    expect(RELIEF_OTHER_LOAN_MESSAGE).toBe(
      'This guard is already on another active loan. Return or cancel that loan first, then record the relief.',
    )
    expect(RELIEF_OTHER_LOAN_MESSAGE).toBe(RELIEF_FROM_FILE_MOVEMENT)
  })
  it('NOT_ACTIVE_LOAN_MESSAGE is the text the action showed before', () => {
    expect(NOT_ACTIVE_LOAN_MESSAGE).toBe('Not an active borrowed loan.')
  })
})

describe('returnManyLoansMessage (O4)', () => {
  it('2 is the owner sentence', () => {
    expect(returnManyLoansMessage(2)).toBe(RETURN_TWO_LOANS_MESSAGE)
  })
  it('3 and 5 are the counted sentence with the real number', () => {
    expect(returnManyLoansMessage(3)).toBe('This guard has 3 active loans. Cancel the wrong ones, then return the last one.')
    expect(returnManyLoansMessage(5)).toBe('This guard has 5 active loans. Cancel the wrong ones, then return the last one.')
  })
  it('a missing, NaN, fractional, infinite or < 2 count falls back to the owner sentence', () => {
    for (const n of [undefined, null, Number.NaN, 1, 0, -4, 2.5, 3.5, Number.POSITIVE_INFINITY, '4']) {
      expect(returnManyLoansMessage(n as unknown as number), String(n)).toBe(RETURN_TWO_LOANS_MESSAGE)
    }
  })
})

describe('mapReturnBorrowedResult: replies', () => {
  it('returned carries the restored detachment', () => {
    expect(map({ status: 'returned', guard_id: GUARD, restored_detachment_id: DET })).toEqual({
      kind: 'ok',
      how: 'returned',
      restoredDetachmentId: DET,
      guardId: GUARD,
      storeClosedUnassigned: null,
    })
    expect(map({ status: 'returned', guard_id: GUARD, restored_detachment_id: null })).toEqual({
      kind: 'ok',
      how: 'returned',
      restoredDetachmentId: null,
      guardId: GUARD,
      storeClosedUnassigned: null,
    })
  })
  it('stamped is ok / stamped with no restored detachment (the guard was not moved)', () => {
    expect(map({ status: 'stamped', guard_id: GUARD })).toEqual({
      kind: 'ok',
      how: 'stamped',
      restoredDetachmentId: null,
      guardId: GUARD,
      storeClosedUnassigned: null,
    })
  })
  it('already_returned is ok (a repeated press is safe)', () => {
    expect(map({ status: 'already_returned', guard_id: GUARD })).toEqual({ kind: 'ok', how: 'already_returned' })
  })
  it('not_borrowed is refused with the old text', () => {
    expect(map({ status: 'not_borrowed' })).toEqual({ kind: 'refused', message: NOT_ACTIVE_LOAN_MESSAGE, code: 'not_borrowed' })
  })
  it('other_open_loan is refused with the sentence for the real count', () => {
    expect(map({ status: 'other_open_loan', open_loans: 2 })).toEqual({ kind: 'refused', message: RETURN_TWO_LOANS_MESSAGE, code: 'other_open_loan' })
    expect(map({ status: 'other_open_loan', open_loans: 4 })).toEqual({
      kind: 'refused',
      message: 'This guard has 4 active loans. Cancel the wrong ones, then return the last one.',
      code: 'other_open_loan',
    })
    expect(map({ status: 'other_open_loan' })).toEqual({ kind: 'refused', message: RETURN_TWO_LOANS_MESSAGE, code: 'other_open_loan' })
    expect(map({ status: 'other_open_loan', open_loans: 'many' })).toEqual({ kind: 'refused', message: RETURN_TWO_LOANS_MESSAGE, code: 'other_open_loan' })
  })
  it('a body that is none of the five statuses is unknown', () => {
    for (const body of [null, undefined, 'returned', 7, [], {}, { status: 'conflict' }, { status: 'committed' }, { status: 'weird' }, { status: 42 }]) {
      expect(map(body), JSON.stringify(body)).toEqual(unknown)
    }
  })
  it('a returned body with a malformed restored_detachment_id is unknown', () => {
    expect(map({ status: 'returned', guard_id: GUARD, restored_detachment_id: 7 })).toEqual(unknown)
  })
  it('a well-formed body with a transport status of 0 is unknown', () => {
    expect(map({ status: 'returned', guard_id: GUARD, restored_detachment_id: DET }, null, 0)).toEqual(unknown)
    expect(map({ status: 'already_returned', guard_id: GUARD }, null, 0)).toEqual(unknown)
  })
})

describe('mapReturnBorrowedResult: errors (fixed text only, h34)', () => {
  it('55P03 (and the other rolled-back codes) is the busy text, never the unknown text', () => {
    for (const code of ['55P03', '40P01', '40001', '57014']) {
      const o = map(null, { code, message: SECRET }, 500)
      expect(o, code).toEqual({ kind: 'refused', message: GUARD_RECORD_BUSY_MESSAGE, code })
    }
  })
  it('P0002 is the not-updated text', () => {
    expect(map(null, { code: 'P0002', message: SECRET }, 400)).toEqual({ kind: 'refused', message: GUARD_RECORD_NOT_UPDATED_MESSAGE, code: 'P0002' })
  })
  it('42501 and every other proven rejection is the fixed refused text', () => {
    for (const code of ['42501', '22023', '23514', 'PGRST202', 'P0001']) {
      expect(map(null, { code, message: SECRET }, 400), code).toEqual({ kind: 'refused', message: COMMIT_REFUSED_MESSAGE, code })
    }
  })
  it('status 0, a 5xx without a rolled-back code, a 4xx without a code and gateway HTML are unknown', () => {
    expect(map(null, { code: '42501', message: SECRET }, 0)).toEqual({ ...unknown, code: '42501' })
    expect(map(null, { code: 'XX000', message: SECRET }, 500)).toEqual({ ...unknown, code: 'XX000' })
    expect(map(null, { message: '<html>502</html>' }, 502)).toEqual(unknown)
    expect(map(null, { message: SECRET }, 400)).toEqual(unknown)
    expect(map(null, { code: undefined, message: SECRET }, undefined)).toEqual(unknown)
  })
  it('the raw database text never appears in any outcome', () => {
    for (const [code, status] of [['55P03', 500], ['P0002', 400], ['42501', 403], ['P0001', 400], ['XX000', 500], [undefined, 0]] as const) {
      expect(JSON.stringify(map(null, { code, message: SECRET }, status)), String(code)).not.toContain('secret_sql_text')
    }
  })
})

describe('returnBorrowedViaRpc', () => {
  it('makes exactly ONE rpc call to gm_return_borrowed with { p_movement_id } and maps the reply', async () => {
    const rpc = vi.fn(async () => ({ data: { status: 'returned', guard_id: GUARD, restored_detachment_id: DET }, error: null, status: 200 }))
    await expect(returnBorrowedViaRpc({ rpc }, LOAN)).resolves.toEqual({
      kind: 'ok',
      how: 'returned',
      restoredDetachmentId: DET,
      guardId: GUARD,
      storeClosedUnassigned: null,
    })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('gm_return_borrowed', { p_movement_id: LOAN })
  })
  it('never retries on an error', async () => {
    const rpc = vi.fn(async () => ({ data: null, error: { code: '55P03', message: SECRET }, status: 500 }))
    await expect(returnBorrowedViaRpc({ rpc }, LOAN)).resolves.toEqual({ kind: 'refused', message: GUARD_RECORD_BUSY_MESSAGE, code: '55P03' })
    expect(rpc).toHaveBeenCalledTimes(1)
  })
  it('a throw, a rejected promise and an empty reply are unknown, not exceptions', async () => {
    const thrown = vi.fn(() => {
      throw new Error(SECRET)
    })
    await expect(returnBorrowedViaRpc({ rpc: thrown }, LOAN)).resolves.toEqual(unknown)
    const rejected = vi.fn(async () => {
      throw new Error(SECRET)
    })
    await expect(returnBorrowedViaRpc({ rpc: rejected }, LOAN)).resolves.toEqual(unknown)
    const empty = vi.fn(async () => undefined as unknown as { data: unknown; error: null; status: number })
    await expect(returnBorrowedViaRpc({ rpc: empty }, LOAN)).resolves.toEqual(unknown)
    expect(thrown).toHaveBeenCalledTimes(1)
    expect(rejected).toHaveBeenCalledTimes(1)
  })
})

describe('mapReturnBorrowedResult: the closed-store reply and the confirmed unassign (3a, #1803; B8)', () => {
  it('returned with store_closed_unassigned carries the marker (the guard was restored WITHOUT a store)', () => {
    expect(map({ status: 'returned', guard_id: GUARD, restored_detachment_id: null, store_closed_unassigned: DET })).toEqual({
      kind: 'ok',
      how: 'returned',
      restoredDetachmentId: null,
      guardId: GUARD,
      storeClosedUnassigned: DET,
    })
    // junk / empty markers do not count
    for (const bad of ['', 7, null]) {
      expect(map({ status: 'returned', guard_id: GUARD, restored_detachment_id: DET, store_closed_unassigned: bad }), String(bad)).toMatchObject({
        storeClosedUnassigned: null,
      })
    }
  })
  it('a reply with no guard_id (the pre-4b shape) still reads: guardId is null', () => {
    expect(map({ status: 'returned' })).toEqual({ kind: 'ok', how: 'returned', restoredDetachmentId: null, guardId: null, storeClosedUnassigned: null })
  })
  it('conflict / store_closed carries the store (nothing was written)', () => {
    expect(map({ status: 'conflict', reason: 'store_closed', detachment_id: DET, detachment_name: 'Alpha', end_date: '2026-10-31' })).toEqual({
      kind: 'store_closed',
      detachmentId: DET,
      detachmentName: 'Alpha',
      endDate: '2026-10-31',
    })
    expect(map({ status: 'conflict', reason: 'store_closed' })).toEqual({
      kind: 'store_closed',
      detachmentId: null,
      detachmentName: null,
      endDate: null,
    })
  })
  it('a bare conflict (any other reason) is unknown, never a success', () => {
    expect(map({ status: 'conflict' })).toEqual(unknown)
    expect(map({ status: 'conflict', reason: 'request_state' })).toEqual(unknown)
  })
  it('guard_out is not a gm_return_borrowed reply', () => {
    expect(map({ status: 'guard_out', current_status: 'resigned' })).toEqual(unknown)
  })
  it('a "restored" body (the other RPC) is not a "returned" one', () => {
    expect(map({ status: 'restored' })).toEqual(unknown)
  })
})

describe('returnBorrowedViaRpc: the closed-store flag', () => {
  const okReply = async () => ({ data: { status: 'returned', guard_id: GUARD, restored_detachment_id: DET }, error: null, status: 200 })
  it('without options sends only { p_movement_id } (the database default is OFF)', async () => {
    const rpc = vi.fn(okReply)
    await returnBorrowedViaRpc({ rpc }, LOAN)
    expect(rpc).toHaveBeenCalledWith('gm_return_borrowed', { p_movement_id: LOAN })
  })
  it('with options sends the flag as a strict boolean: only true is true', async () => {
    const rpc = vi.fn(okReply)
    await returnBorrowedViaRpc({ rpc }, LOAN, { unassignIfStoreClosed: false })
    expect(rpc).toHaveBeenLastCalledWith('gm_return_borrowed', { p_movement_id: LOAN, p_unassign_if_store_closed: false })
    await returnBorrowedViaRpc({ rpc }, LOAN, { unassignIfStoreClosed: true })
    expect(rpc).toHaveBeenLastCalledWith('gm_return_borrowed', { p_movement_id: LOAN, p_unassign_if_store_closed: true })
    await returnBorrowedViaRpc({ rpc }, LOAN, {})
    expect(rpc).toHaveBeenLastCalledWith('gm_return_borrowed', { p_movement_id: LOAN, p_unassign_if_store_closed: false })
  })
})
