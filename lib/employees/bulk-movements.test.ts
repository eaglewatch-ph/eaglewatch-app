import { describe, it, expect } from 'vitest'
import {
  BULK_MOVEMENT_GROUPS, BULK_MOVEMENT_TYPES, BULK_MOVEMENT_CAP,
  isBulkMovementType, statusForBulkMovement, isLegalBulkTransition,
  requiresEndDate, requiresReason, requiresTargetDetachment,
  partitionAppliedMoves, undoMovesForToken, formatGuardLabel, MOVE_NOT_VERIFIED_REASON,
  STATUS_NOT_VERIFIED_REASON, BULK_APPLY_FAILED_MESSAGE, hasFailedApplyGroup, type AppliedMoveRow,
  describeSkipReason, bulkRpcFailureMessage, BULK_APPLY_BUSY_MESSAGE, BULK_UNDO_BUSY_MESSAGE, BULK_UNDO_FAILED_MESSAGE, summarizeUndoRows, undoKeptClosedMessage, undoMovedOnMessage, undoMovedOnGuardLines, undoWithoutStoreResult,
} from './bulk-movements'

describe('bulk-movement allowlist', () => {
  it('exposes exactly the 11 locked types across 4 groups', () => {
    expect(BULK_MOVEMENT_TYPES).toHaveLength(11)
    expect(BULK_MOVEMENT_GROUPS.map((g) => g.id)).toEqual(['offboarding', 'assignment', 'discipline', 'leave'])
    expect(isBulkMovementType('assignment_order')).toBe(true)
    expect(isBulkMovementType('on_maternity_leave')).toBe(false)
    expect(isBulkMovementType('request_back_to_duty')).toBe(false)
  })
  it('caps at 200', () => { expect(BULK_MOVEMENT_CAP).toBe(200) })
})

describe('statusForBulkMovement (mirrors statusForMovement)', () => {
  it('maps AO to on_duty and everything else to itself', () => {
    expect(statusForBulkMovement('assignment_order')).toBe('on_duty')
    expect(statusForBulkMovement('resigned')).toBe('resigned')
    expect(statusForBulkMovement('on_sick_leave')).toBe('on_sick_leave')
    expect(statusForBulkMovement('suspended')).toBe('suspended')
  })
})

describe('field requirements', () => {
  it('requires end date for leaves + discipline only', () => {
    expect(requiresEndDate('on_sick_leave')).toBe(true)
    expect(requiresEndDate('suspended')).toBe(true)
    expect(requiresEndDate('under_investigation')).toBe(true)
    expect(requiresEndDate('resigned')).toBe(false)
    expect(requiresEndDate('assignment_order')).toBe(false)
  })
  it('requires reason for offboarding + discipline only', () => {
    expect(requiresReason('resigned')).toBe(true)
    expect(requiresReason('suspended')).toBe(true)
    expect(requiresReason('on_sick_leave')).toBe(false)
    expect(requiresReason('assignment_order')).toBe(false)
  })
  it('requires target detachment for AO only', () => {
    expect(requiresTargetDetachment('assignment_order')).toBe(true)
    expect(requiresTargetDetachment('resigned')).toBe(false)
  })
})

describe('isLegalBulkTransition', () => {
  it('never legal from a terminal status', () => {
    for (const t of BULK_MOVEMENT_TYPES) {
      expect(isLegalBulkTransition('resigned', t)).toBe(false)
      expect(isLegalBulkTransition('awol_permanent', t)).toBe(false)
      expect(isLegalBulkTransition('deceased', t)).toBe(false)
    }
  })
  it('offboarding legal from any non-terminal', () => {
    expect(isLegalBulkTransition('on_duty', 'resigned')).toBe(true)
    expect(isLegalBulkTransition('on_sick_leave', 'dismissed')).toBe(true)
    expect(isLegalBulkTransition('awol_confirmed', 'backout')).toBe(true)
    expect(isLegalBulkTransition('new_guard', 'resigned')).toBe(true)
  })
  it('AO legal only from assignable statuses', () => {
    expect(isLegalBulkTransition('on_duty', 'assignment_order')).toBe(true)
    expect(isLegalBulkTransition('new_guard', 'assignment_order')).toBe(true)
    expect(isLegalBulkTransition('reserve', 'assignment_order')).toBe(true)
    expect(isLegalBulkTransition('on_sick_leave', 'assignment_order')).toBe(false)
    expect(isLegalBulkTransition('suspended', 'assignment_order')).toBe(false)
    expect(isLegalBulkTransition('awol_confirmed', 'assignment_order')).toBe(false)
  })
  it('leave legal only from on/around-duty (not from another leave / discipline / awol)', () => {
    expect(isLegalBulkTransition('on_duty', 'on_sick_leave')).toBe(true)
    expect(isLegalBulkTransition('reserve', 'on_vacation_leave')).toBe(true)
    expect(isLegalBulkTransition('floating', 'on_emergency_leave')).toBe(true)
    expect(isLegalBulkTransition('on_sick_leave', 'on_vacation_leave')).toBe(false)
    expect(isLegalBulkTransition('suspended', 'on_sick_leave')).toBe(false)
    expect(isLegalBulkTransition('awol_confirmed', 'on_sick_leave')).toBe(false)
    expect(isLegalBulkTransition('new_guard', 'on_sick_leave')).toBe(false)
  })
  it('discipline legal from non-terminal except the same target (no-op)', () => {
    expect(isLegalBulkTransition('on_duty', 'suspended')).toBe(true)
    expect(isLegalBulkTransition('on_sick_leave', 'under_investigation')).toBe(true)
    expect(isLegalBulkTransition('suspended', 'suspended')).toBe(false)
    expect(isLegalBulkTransition('under_investigation', 'under_investigation')).toBe(false)
  })
})

describe('formatGuardLabel', () => {
  it('combines name + guard code', () => {
    expect(formatGuardLabel('DELA CRUZ, J.', '90003')).toBe('DELA CRUZ, J. (90003)')
  })
  it('falls back to name only when there is no code', () => {
    expect(formatGuardLabel('DELA CRUZ, J.', null)).toBe('DELA CRUZ, J.')
    expect(formatGuardLabel('DELA CRUZ, J.', '')).toBe('DELA CRUZ, J.')
  })
  it('falls back to code only when there is no name', () => {
    expect(formatGuardLabel(null, '90003')).toBe('90003')
    expect(formatGuardLabel('', '90003')).toBe('90003')
  })
  it('returns an empty string when neither is present', () => {
    expect(formatGuardLabel(null, null)).toBe('')
    expect(formatGuardLabel('', '')).toBe('')
  })
})

describe('partitionAppliedMoves', () => {
  const row = (guardId: string): AppliedMoveRow => ({ guardId, movementId: `m-${guardId}`, episodeClosedId: null })
  const TARGET = 'det-target'

  it('counts a guard as moved when its detachment now equals the target', () => {
    const { moved, notMoved } = partitionAppliedMoves([row('g1')], new Map([['g1', TARGET]]), TARGET)
    expect(moved.map((r) => r.guardId)).toEqual(['g1'])
    expect(notMoved).toEqual([])
  })

  it('flags a guard as NOT moved when its detachment still points elsewhere (orphaned AO)', () => {
    const { moved, notMoved } = partitionAppliedMoves([row('g1')], new Map([['g1', 'det-old-closed']]), TARGET)
    expect(moved).toEqual([])
    expect(notMoved.map((r) => r.guardId)).toEqual(['g1'])
  })

  it('flags NOT moved when the guard could not be re-read (absent from the map)', () => {
    const { moved, notMoved } = partitionAppliedMoves([row('g1')], new Map(), TARGET)
    expect(moved).toEqual([])
    expect(notMoved.map((r) => r.guardId)).toEqual(['g1'])
  })

  it('flags NOT moved when the re-read detachment is null', () => {
    const { moved, notMoved } = partitionAppliedMoves(
      [row('g1')], new Map<string, string | null>([['g1', null]]), TARGET,
    )
    expect(moved).toEqual([])
    expect(notMoved.map((r) => r.guardId)).toEqual(['g1'])
  })

  it('splits a mixed batch, preserving each row payload for the undo token', () => {
    const { moved, notMoved } = partitionAppliedMoves(
      [row('g1'), row('g2'), row('g3')],
      new Map<string, string | null>([['g1', TARGET], ['g2', 'det-old'], ['g3', TARGET]]),
      TARGET,
    )
    expect(moved.map((r) => r.guardId)).toEqual(['g1', 'g3'])
    expect(notMoved.map((r) => r.guardId)).toEqual(['g2'])
    expect(moved[0]).toEqual({ guardId: 'g1', movementId: 'm-g1', episodeClosedId: null })
  })

  it('returns empty partitions for an empty applied list', () => {
    expect(partitionAppliedMoves([], new Map(), TARGET)).toEqual({ moved: [], notMoved: [] })
  })

  it('is field-agnostic — partitions on a status target the same way (non-AO reuse)', () => {
    // The masterlist bulk tool reuses this to verify `status` (offboarding /
    // discipline / leave) instead of `detachment_id`. Same logic, status values.
    const { moved, notMoved } = partitionAppliedMoves(
      [row('g1'), row('g2')],
      new Map<string, string | null>([['g1', 'on_sick_leave'], ['g2', 'on_duty']]),
      'on_sick_leave',
    )
    expect(moved.map((r) => r.guardId)).toEqual(['g1'])       // status landed on the target
    expect(notMoved.map((r) => r.guardId)).toEqual(['g2'])    // status never changed (orphaned movement)
  })
})

describe('MOVE_NOT_VERIFIED_REASON', () => {
  it('is a non-empty human string', () => {
    expect(typeof MOVE_NOT_VERIFIED_REASON).toBe('string')
    expect(MOVE_NOT_VERIFIED_REASON.length).toBeGreaterThan(0)
  })
})

describe('STATUS_NOT_VERIFIED_REASON', () => {
  it('is a non-empty human string distinct from the detachment reason', () => {
    expect(typeof STATUS_NOT_VERIFIED_REASON).toBe('string')
    expect(STATUS_NOT_VERIFIED_REASON.length).toBeGreaterThan(0)
    expect(STATUS_NOT_VERIFIED_REASON).not.toBe(MOVE_NOT_VERIFIED_REASON)
  })
})

describe('undoMovesForToken', () => {
  const mv = (guardId: string, episodeClosedId: string | null): AppliedMoveRow =>
    ({ guardId, movementId: `m-${guardId}`, episodeClosedId })

  it('drops episodeClosedId for notMoved orphans but keeps it for moved rows', () => {
    // g2 is an orphaned offboarding: its episode was never actually closed, so
    // undo must NOT delete the still-open live episode.
    const applied = [mv('g1', 'epi-1'), mv('g2', 'epi-2')]
    const out = undoMovesForToken(applied, [mv('g2', 'epi-2')])
    expect(out.find((r) => r.guardId === 'g1')?.episodeClosedId).toBe('epi-1')  // moved: kept
    expect(out.find((r) => r.guardId === 'g2')?.episodeClosedId).toBeNull()      // orphan: dropped
  })

  it('still covers every inserted movement (so undo also deletes orphaned rows)', () => {
    const out = undoMovesForToken([mv('g1', 'epi-1'), mv('g2', 'epi-2')], [mv('g2', 'epi-2')])
    expect(out.map((r) => r.movementId)).toEqual(['m-g1', 'm-g2'])
  })

  it('is a no-op for rows that never carried an episode id (AO / leave / discipline)', () => {
    const out = undoMovesForToken([mv('g1', null), mv('g2', null)], [mv('g2', null)])
    expect(out.every((r) => r.episodeClosedId === null)).toBe(true)
    expect(out.map((r) => r.guardId)).toEqual(['g1', 'g2'])
  })
})

describe('hasFailedApplyGroup', () => {
  it('is true when any skipped row carries the fixed apply-failure text (the misfiled apply reports a failed RPC group inside an ok result)', () => {
    expect(hasFailedApplyGroup({ skipped: [{ reason: 'x' }, { reason: BULK_APPLY_FAILED_MESSAGE }] })).toBe(true)
  })
  it('is false for ordinary skips or none', () => {
    expect(hasFailedApplyGroup({ skipped: [{ reason: 'No longer filing at the wrong store' }] })).toBe(false)
    expect(hasFailedApplyGroup({ skipped: [] })).toBe(false)
    expect(hasFailedApplyGroup({})).toBe(false)
  })
})

describe('store_closed skip + 55P03 mapping + undo rows summary (3b-1 B4/B5)', () => {
  it('describeSkipReason words store_closed with fixed copy', () => {
    expect(describeSkipReason('store_closed')).toBe('Store has closed — pick an active detachment')
  })
  it('bulkRpcFailureMessage: 55P03 -> busy text, 55000 and anything else -> the reload text, never database text', () => {
    expect(bulkRpcFailureMessage('apply', '55P03')).toBe(BULK_APPLY_BUSY_MESSAGE)
    expect(bulkRpcFailureMessage('undo', '55P03')).toBe(BULK_UNDO_BUSY_MESSAGE)
    expect(bulkRpcFailureMessage('apply', '55000')).toBe(BULK_APPLY_FAILED_MESSAGE)
    expect(bulkRpcFailureMessage('undo', '55000')).toBe(BULK_UNDO_FAILED_MESSAGE)
    expect(bulkRpcFailureMessage('undo', undefined)).toBe(BULK_UNDO_FAILED_MESSAGE)
  })
  it('summarizeUndoRows counts undone, keeps refused rows with THEIR paired episode, and lists unassigned rows', () => {
    const rows = [
      { o_movement_id: 'm1', o_undone: true, o_skip_reason: null, o_unassigned: false, o_closed_store_id: null },
      { o_movement_id: 'm2', o_undone: false, o_skip_reason: 'store_closed', o_unassigned: false, o_closed_store_id: 's9' },
      { o_movement_id: 'm3', o_undone: false, o_skip_reason: 'not_undoable', o_unassigned: false, o_closed_store_id: null },
      { o_movement_id: 'm4', o_undone: true, o_skip_reason: 'store_closed', o_unassigned: true, o_closed_store_id: 's9', o_guard_id: 'g4' },
    ]
    const out = summarizeUndoRows(rows, ['m1', 'm2', 'm3', 'm4'], ['e1', 'e2', null, 'e4'])
    expect(out.undone).toBe(2)
    expect(out.keptClosed).toEqual({ movementIds: ['m2'], episodeIds: ['e2'] })
    expect(out.unassigned).toEqual([{ movementId: 'm4', closedStoreId: 's9', guardId: 'g4' }])
  })
  it('undoKeptClosedMessage', () => {
    expect(undoKeptClosedMessage(3, 2)).toBe('3 undone, 2 kept because the old store has closed')
  })
})

describe('undoWithoutStoreResult (R1-F4)', () => {
  it('counts only unassigned guards as store-less and words the rest separately', () => {
    expect(undoWithoutStoreResult({ undone: 1, unassigned: 1 })).toEqual({ tone: 'success', text: '1 guard restored without a store — reassign them.' })
    expect(undoWithoutStoreResult({ undone: 3, unassigned: 2 }).text).toBe('2 guards restored without a store — reassign them. 1 guard went back to their store.')
  })
  it('none unassigned: no store-less claim; nothing undone: info, never a success', () => {
    expect(undoWithoutStoreResult({ undone: 2 })).toEqual({ tone: 'success', text: '2 guards undone and back on their store (it has reopened).' })
    expect(undoWithoutStoreResult({ undone: 0 }).tone).toBe('info')
    expect(undoWithoutStoreResult({}).tone).toBe('info')
  })
})

// #1752: a bulk undo skips a guard who moved on / an edited record / a guard with a newer movement.
describe('summarizeUndoRows: guard_moved rows (#1752)', () => {
  it('lists a guard_moved row in keptMovedOn, never as undone and never as a closed-store / licence retry [a skipped row reported as undone]', () => {
    const rows = [
      { o_movement_id: 'm1', o_undone: true, o_skip_reason: null, o_unassigned: false, o_closed_store_id: null },
      { o_movement_id: 'm2', o_undone: false, o_skip_reason: 'guard_moved', o_unassigned: false, o_closed_store_id: null, o_guard_id: 'g2' },
    ] as Parameters<typeof summarizeUndoRows>[0]
    const s = summarizeUndoRows(rows, ['m1', 'm2'], ['e1', 'e2'])
    expect(s.undone).toBe(1)
    expect(s.keptMovedOn).toEqual(['m2'])
    expect(s.keptClosed.movementIds).toEqual([])
    expect(s.licenceBlocked.movementIds).toEqual([])
  })
  it('the message and the skip-reason copy are fixed text', () => {
    expect(undoMovedOnMessage(0, 2)).toBe('2 not undone: the guard has moved on or the movement was edited since — undo them one at a time')
    expect(undoMovedOnMessage(3, 1)).toBe('3 undone. 1 not undone: the guard has moved on or the movement was edited since — undo them one at a time')
    expect(describeSkipReason('guard_moved')).toBe('The guard has moved on or the movement was edited since — undo it one at a time')
  })
})

// #213: a held / unprovable skip was folded into the generic "moved on ... undo them one at a time" advice, though the single undo refuses it too.
describe('undoMovedOnGuardLines (#251)', () => {
  it('one line per guard with its own advice, capped with an "and N more" line', () => {
    const lines = undoMovedOnGuardLines([
      { guardId: 'g1', name: 'Guard One', reason: 'provenance_unverified' },
      { guardId: 'g2', name: 'Guard Two', reason: 'prior_store_missing' },
      { guardId: 'g3', name: null, reason: 'guard_moved' },
    ], 5)
    expect(lines).toEqual([
      `Guard One: ${describeSkipReason('provenance_unverified')}`,
      `Guard Two: ${describeSkipReason('prior_store_missing')}`,
      `A guard: ${describeSkipReason('guard_moved')}`,
      'and 2 more',
    ])
  })
})

describe('undoMovedOnMessage: per-reason skips (#213)', () => {
  it('summarizeUndoRows counts the non-guard_moved reasons separately and keeps them in keptMovedOn', () => {
    const rows = [
      { o_movement_id: 'm1', o_undone: false, o_skip_reason: 'provenance_unverified', o_unassigned: false, o_closed_store_id: null },
      { o_movement_id: 'm2', o_undone: false, o_skip_reason: 'provenance_unverified', o_unassigned: false, o_closed_store_id: null },
      { o_movement_id: 'm3', o_undone: false, o_skip_reason: 'guard_moved', o_unassigned: false, o_closed_store_id: null },
    ] as Parameters<typeof summarizeUndoRows>[0]
    const s = summarizeUndoRows(rows, ['m1', 'm2', 'm3'], [null, null, null])
    expect(s.keptMovedOn).toEqual(['m1', 'm2', 'm3'])
    expect(s.keptReasons).toEqual({ provenance_unverified: 2 })
  })
  it('a held skip says it is held and where to clear it, with no "undo them one at a time" advice', () => {
    const text = undoMovedOnMessage(0, 2, { provenance_unverified: 2 })
    expect(text).toContain('held for a super-admin check')
    expect(text).toContain('Held movements')
    expect(text).not.toContain('one at a time')
  })
  it('a mixed batch keeps the generic advice only for the guard_moved share', () => {
    const text = undoMovedOnMessage(3, 3, { provenance_unverified: 1, prior_store_missing: 1 })
    expect(text.startsWith('3 undone. ')).toBe(true)
    expect(text).toContain('1 not undone: the guard has moved on or the movement was edited since — undo them one at a time')
    expect(text).toContain('held for a super-admin check')
    expect(text).toContain('can no longer be confirmed')
  })
})

describe('summarizeUndoRows: licence_blocked rows (rev 5, F2)', () => {
  it('lists a licence_blocked row separately, pairs its episode and counts only o_undone rows as undone [a skipped row reported as undone]', () => {
    const rows = [
      { o_movement_id: 'm1', o_undone: true, o_skip_reason: null, o_unassigned: false, o_closed_store_id: null },
      { o_movement_id: 'm2', o_undone: false, o_skip_reason: 'licence_blocked', o_unassigned: false, o_closed_store_id: null },
    ] as Parameters<typeof summarizeUndoRows>[0]
    const s = summarizeUndoRows(rows, ['m1', 'm2'], ['e1', 'e2'])
    expect(s.undone).toBe(1)
    expect(s.licenceBlocked).toEqual({ movementIds: ['m2'], episodeIds: ['e2'] })
    expect(s.keptClosed.movementIds).toEqual([])
  })
})
