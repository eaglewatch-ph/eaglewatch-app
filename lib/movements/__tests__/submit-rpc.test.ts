import { describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn() }))

import { BLOCKING_TAG_MESSAGE, mapSubmitMovementResult, submitMovementViaRpc } from '../submit-rpc'
import { COMMIT_REFUSED_MESSAGE, GUARD_RECORD_BUSY_MESSAGE } from '../commit-messages'
import { FILE_OUTCOME_UNKNOWN_MESSAGE } from '../file-movement'
import { USER_MESSAGES } from '@/lib/rate-limit/limits'

const err = (code: string, message = 'x', status = 400) => ({ data: null, error: { code, message }, status })
const OK = { status: 'committed', id: 'm1', duplicate_of: null, review_status: 'pending', licence_hold: null, rbtd_violation_count: 2, rbtd_is_discipline_case: true }

describe('mapSubmitMovementResult: what the user is told, what the caller learns', () => {
  // Catches a rejected one-open-RBTD index folded into the generic refusal: the form could no longer offer "Open it".
  it('the one-open-RBTD unique violation is its own outcome; another 23505 is not', () => {
    expect(mapSubmitMovementResult(err('23505', 'duplicate key value violates unique constraint "gmr_one_open_rbtd_per_guard"', 409))).toEqual({ kind: 'one_open_rbtd', code: '23505' })
    expect(mapSubmitMovementResult(err('23505', 'duplicate key value violates unique constraint "other_idx"', 409)).kind).toBe('refused')
  })
  // Catches database text (policy / column names) reaching the browser for a refused gate or payload.
  it('a refused gate or payload (42501 / 22023) is the fixed sentence; the two authored raises have their own', () => {
    expect(mapSubmitMovementResult(err('42501', 'new row violates row-level security policy for table "guard_movement_reports"', 403))).toMatchObject({ kind: 'refused', message: COMMIT_REFUSED_MESSAGE })
    expect(mapSubmitMovementResult(err('22023', 'gm_submit_movement: column "duplicate_of" is set by the function'))).toMatchObject({ kind: 'refused', message: COMMIT_REFUSED_MESSAGE })
    expect(mapSubmitMovementResult(err('22023', 'blocking_tag'))).toMatchObject({ kind: 'refused', message: BLOCKING_TAG_MESSAGE })
  })
  // Catches a spent quota reading as a generic refusal (the supervisor would get no hint to wait) or any other 54000 (e.g. a row too large) being called a rate limit.
  it('54000 with the text rate_limited is the usual rate-limit sentence; a bare 54000 is the generic refusal', () => {
    expect(mapSubmitMovementResult(err('54000', 'rate_limited'))).toMatchObject({ kind: 'refused', message: USER_MESSAGES.movement_submit })
    expect(mapSubmitMovementResult(err('54000', 'row is too big')).kind).toBe('refused')
    expect((mapSubmitMovementResult(err('54000', 'row is too big')) as { message: string }).message).not.toBe(USER_MESSAGES.movement_submit)
  })
  // Catches a lock timeout reading as a refusal (the user would think they may not file) or a lost reply reading as "nothing saved".
  it('55P03 is busy (proven rolled back); a lost reply and a malformed reply are unknown', () => {
    expect(mapSubmitMovementResult(err('55P03', 'lock timeout', 400))).toMatchObject({ kind: 'busy', message: GUARD_RECORD_BUSY_MESSAGE })
    expect(mapSubmitMovementResult({ data: null, error: { code: '', message: 'fetch failed' }, status: 0 })).toMatchObject({ kind: 'unknown', message: FILE_OUTCOME_UNKNOWN_MESSAGE })
    expect(mapSubmitMovementResult({ data: { status: 'committed' }, error: null, status: 200 }).kind).toBe('unknown')
  })
  it('a committed reply carries the database values (duplicate, hold, discipline fields)', () => {
    expect(mapSubmitMovementResult({ data: { ...OK, duplicate_of: 'o1', review_status: 'needs_review', licence_hold: { state: 'missing', date: null } }, error: null, status: 200 })).toEqual({
      kind: 'committed', id: 'm1', duplicateOf: 'o1', reviewStatus: 'needs_review', licenceHold: { state: 'missing', date: null }, rbtdViolationCount: 2, rbtdIsDisciplineCase: true,
    })
  })
})

describe('submitMovementViaRpc', () => {
  // Catches a retry or a throw: a thrown call may have reached the database, so it is unknown and is called exactly once.
  it('calls gm_submit_movement once with the row only (no note argument); a throw is unknown', async () => {
    const rpc = vi.fn(async () => ({ data: OK, error: null, status: 200 }))
    expect((await submitMovementViaRpc({ rpc }, { row: { guard_id: 'g' } })).kind).toBe('committed')
    expect(rpc).toHaveBeenCalledWith('gm_submit_movement', { p_row: { guard_id: 'g' } })
    const boom = vi.fn(async () => { throw new Error('net') })
    expect((await submitMovementViaRpc({ rpc: boom }, { row: {} })).kind).toBe('unknown')
    expect(boom).toHaveBeenCalledTimes(1)
  })
})
