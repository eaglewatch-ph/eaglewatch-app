// __tests__/lib/movements/transitions-data.test.ts
//
// Batch B: the canonical movement-type-aware transition map. These are the
// single-source-of-truth invariants every UI surface + the server funnel
// derive from — keep them exhaustive.

import { describe, it, expect } from 'vitest'
import {
  MOVEMENT_ALLOWED_TRANSITIONS,
  movementAllowedTransitions,
  isAllowedMovementTransition,
  movementManualTargets,
  movementPrimaryTarget,
  movementTransitionActionLabel,
  illegalMovementTransitionMessage,
  type MovementStatus,
} from '@/lib/movements/transitions-data'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'

const ALL_STATUSES = Object.keys(MOVEMENT_ALLOWED_TRANSITIONS) as MovementStatus[]
const ALL_TYPES = Object.keys(MOVEMENT_LABEL)
const NON_RBTD_TYPES = ALL_TYPES.filter((t) => t !== 'request_back_to_duty')
const NON_ODB_TYPES = ALL_TYPES.filter((t) => t !== 'on_duty_borrowed')

describe('movementAllowedTransitions — per-type carve-outs', () => {
  it('RBTD never enters acknowledged, from any status', () => {
    for (const from of ALL_STATUSES) {
      expect(
        movementAllowedTransitions('request_back_to_duty', from),
      ).not.toContain('acknowledged')
    }
  })

  it('on_duty_borrowed never enters acknowledged, from any status', () => {
    for (const from of ALL_STATUSES) {
      expect(
        movementAllowedTransitions('on_duty_borrowed', from),
      ).not.toContain('acknowledged')
    }
  })

  it('only on_duty_borrowed may enter borrowed', () => {
    for (const type of NON_ODB_TYPES) {
      for (const from of ALL_STATUSES) {
        expect(movementAllowedTransitions(type, from)).not.toContain('borrowed')
      }
    }
    expect(movementAllowedTransitions('on_duty_borrowed', 'pending')).toContain('borrowed')
  })

  it('only RBTD may enter approved_back_to_duty / back_to_duty', () => {
    for (const type of NON_RBTD_TYPES) {
      for (const from of ALL_STATUSES) {
        const targets = movementAllowedTransitions(type, from)
        expect(targets).not.toContain('approved_back_to_duty')
        expect(targets).not.toContain('back_to_duty')
      }
    }
    expect(movementAllowedTransitions('request_back_to_duty', 'pending')).toContain('approved_back_to_duty')
    expect(movementAllowedTransitions('request_back_to_duty', 'flagged')).toContain('approved_back_to_duty')
    expect(movementAllowedTransitions('request_back_to_duty', 'approved_back_to_duty')).toContain('back_to_duty')
  })

  it('carve-in: needs_review → borrowed exists for on_duty_borrowed ONLY', () => {
    expect(movementAllowedTransitions('on_duty_borrowed', 'needs_review')).toContain('borrowed')
    expect(movementAllowedTransitions('on_sick_leave', 'needs_review')).not.toContain('borrowed')
    // and the base map itself stays untouched (no borrowed under needs_review)
    expect(MOVEMENT_ALLOWED_TRANSITIONS.needs_review).not.toContain('borrowed')
  })

  it('ordinary leave keeps the base-map edges minus restricted targets', () => {
    expect(movementAllowedTransitions('on_sick_leave', 'pending')).toEqual(
      ['acknowledged', 'flagged', 'cancelled', 'withdrawn'],
    )
    expect(movementAllowedTransitions('on_sick_leave', 'acknowledged')).toEqual(
      ['pending', 'flagged', 'cancelled'],
    )
  })

  it('unknown/null movement type: restricted targets are denied (fail closed)', () => {
    expect(movementAllowedTransitions(null, 'pending')).toEqual(
      ['acknowledged', 'flagged', 'cancelled', 'withdrawn'],
    )
  })

  it('terminal statuses stay terminal for every type', () => {
    for (const type of ALL_TYPES) {
      expect(movementAllowedTransitions(type, 'cancelled')).toEqual([])
      expect(movementAllowedTransitions(type, 'withdrawn')).toEqual([])
    }
  })
})

describe('isAllowedMovementTransition (type-aware)', () => {
  it('allows pending → acknowledged for a leave', () => {
    expect(isAllowedMovementTransition('on_sick_leave', 'pending', 'acknowledged')).toBe(true)
  })
  it('blocks pending → acknowledged for RBTD and on_duty_borrowed', () => {
    expect(isAllowedMovementTransition('request_back_to_duty', 'pending', 'acknowledged')).toBe(false)
    expect(isAllowedMovementTransition('on_duty_borrowed', 'pending', 'acknowledged')).toBe(false)
  })
  it('blocks pending → approved_back_to_duty for a leave (the old funnel hole)', () => {
    expect(isAllowedMovementTransition('on_sick_leave', 'pending', 'approved_back_to_duty')).toBe(false)
  })
  it('blocks pending → borrowed for a leave', () => {
    expect(isAllowedMovementTransition('on_sick_leave', 'pending', 'borrowed')).toBe(false)
  })
  it('allows the automatic RBTD edges', () => {
    expect(isAllowedMovementTransition('request_back_to_duty', 'approved_back_to_duty', 'back_to_duty')).toBe(true)
    expect(isAllowedMovementTransition('request_back_to_duty', 'back_to_duty', 'approved_back_to_duty')).toBe(true)
  })
})

describe('movementManualTargets — excludes automatic-only edges', () => {
  it('RBTD approved_back_to_duty: manual = pending + cancelled (no back_to_duty)', () => {
    expect(movementManualTargets('request_back_to_duty', 'approved_back_to_duty')).toEqual(
      ['pending', 'cancelled'],
    )
  })
  it('RBTD back_to_duty: no manual targets at all', () => {
    expect(movementManualTargets('request_back_to_duty', 'back_to_duty')).toEqual([])
  })
  it('pending on_duty_borrowed: borrowed replaces acknowledged', () => {
    const targets = movementManualTargets('on_duty_borrowed', 'pending')
    expect(targets).toContain('borrowed')
    expect(targets).not.toContain('acknowledged')
  })
  it('manual targets are always a subset of allowed transitions', () => {
    for (const type of ALL_TYPES) {
      for (const from of ALL_STATUSES) {
        const allowed = movementAllowedTransitions(type, from)
        for (const t of movementManualTargets(type, from)) {
          expect(allowed).toContain(t)
        }
      }
    }
  })
})

describe('movementPrimaryTarget — keyboard a / primary row action', () => {
  it('RBTD → approved_back_to_duty', () => {
    expect(movementPrimaryTarget('request_back_to_duty', 'pending')).toBe('approved_back_to_duty')
    expect(movementPrimaryTarget('request_back_to_duty', 'flagged')).toBe('approved_back_to_duty')
  })
  it('on_duty_borrowed pending AND needs_review → borrowed', () => {
    expect(movementPrimaryTarget('on_duty_borrowed', 'pending')).toBe('borrowed')
    expect(movementPrimaryTarget('on_duty_borrowed', 'needs_review')).toBe('borrowed')
  })
  it('everything else → acknowledged', () => {
    expect(movementPrimaryTarget('on_sick_leave', 'pending')).toBe('acknowledged')
    expect(movementPrimaryTarget(null, 'pending')).toBe('acknowledged')
  })
  it('whenever an accept verb exists, the primary target is one of them', () => {
    // 'a' must resolve to the row's accept verb (acknowledge / approve /
    // confirm). When a (type, status) has NO accept verb at all (e.g. a
    // flagged On Duty – Borrowed loan must go back to pending first), 'a'
    // dispatches and the funnel rejects with the friendly message — that
    // case is exempt.
    const ACCEPT_VERBS: MovementStatus[] = ['acknowledged', 'approved_back_to_duty', 'borrowed']
    for (const type of ALL_TYPES) {
      for (const from of ['pending', 'flagged', 'needs_review'] as MovementStatus[]) {
        const target = movementPrimaryTarget(type, from)
        const manual = movementManualTargets(type, from)
        const accepts = manual.filter((t) => ACCEPT_VERBS.includes(t))
        if (accepts.length > 0) {
          expect(accepts).toContain(target)
        }
      }
    }
  })
})

describe('movementTransitionActionLabel — one label source (OOS#4)', () => {
  it('maps each target to its action verb', () => {
    expect(movementTransitionActionLabel('pending', 'acknowledged')).toBe('Acknowledge')
    expect(movementTransitionActionLabel('pending', 'approved_back_to_duty')).toBe('Approve (Back to Duty)')
    expect(movementTransitionActionLabel('pending', 'borrowed')).toBe('Confirm Borrowed')
    expect(movementTransitionActionLabel('pending', 'flagged')).toBe('Flag')
    expect(movementTransitionActionLabel('pending', 'cancelled')).toBe('Cancel')
    expect(movementTransitionActionLabel('pending', 'withdrawn')).toBe('Withdraw')
  })
  it('pending target label depends on the from-status', () => {
    expect(movementTransitionActionLabel('acknowledged', 'pending')).toBe('Back to Pending')
    expect(movementTransitionActionLabel('flagged', 'pending')).toBe('Back to Pending')
    expect(movementTransitionActionLabel('needs_review', 'pending')).toBe('Reset to Pending')
  })
})

describe('illegalMovementTransitionMessage — friendly funnel errors', () => {
  it('keeps the RBTD-acknowledge copy', () => {
    expect(
      illegalMovementTransitionMessage('request_back_to_duty', 'pending', 'acknowledged'),
    ).toContain('cannot be acknowledged')
  })
  it('keeps the borrowed-only copy', () => {
    expect(
      illegalMovementTransitionMessage('on_sick_leave', 'pending', 'borrowed'),
    ).toContain('Only an On Duty – Borrowed movement')
  })
  it('explains the on_duty_borrowed acknowledge denial', () => {
    expect(
      illegalMovementTransitionMessage('on_duty_borrowed', 'pending', 'acknowledged'),
    ).toContain('Confirm Borrowed')
  })
  it('explains the RBTD-only approve denial', () => {
    expect(
      illegalMovementTransitionMessage('on_sick_leave', 'pending', 'approved_back_to_duty'),
    ).toContain('Request Back to Duty')
  })
  it('falls back to a generic message with the type label', () => {
    expect(
      illegalMovementTransitionMessage('on_sick_leave', 'cancelled', 'pending'),
    ).toContain('Sick Leave')
  })
})
