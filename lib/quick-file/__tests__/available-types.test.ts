import { describe, it, expect } from 'vitest'
import {
  availableMovementTypes,
  availableRequestTypes,
  canSupervisorFileMovement,
  isMovementBlockedForTerminalGuard,
  terminalGuardBlockMessage,
  isRequestBlockedForTerminalGuard,
  terminalGuardRequestBlockMessage,
  REQUEST_TYPE_TO_MOVEMENT_TYPE,
  SUPERVISOR_FILABLE_MOVEMENT_TYPES,
  TERMINAL_FILABLE_MOVEMENT_TYPES,
} from '../available-types'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import type { RequestType } from '@/lib/guard-requests/types'

describe('availableMovementTypes', () => {
  it('admin includes the AO family + terminal types and excludes awol_unverified', () => {
    const vals = availableMovementTypes('admin').map((t) => t.value)
    expect(vals).toContain('assignment_order')
    expect(vals).toContain('resigned')
    expect(vals).toContain('on_sick_leave')
    expect(vals).not.toContain('awol_unverified')
  })

  it('supervisor is restricted to the supervisor-filable allow-list', () => {
    const vals = availableMovementTypes('supervisor').map((t) => t.value)
    // Every returned value must be in the allow-list, and nothing else.
    for (const v of vals) expect(SUPERVISOR_FILABLE_MOVEMENT_TYPES.has(v)).toBe(true)
    expect(vals.sort()).toEqual([...SUPERVISOR_FILABLE_MOVEMENT_TYPES].sort())
  })

  it('supervisor includes the leave family + RBTD but NOT admin-only types', () => {
    const vals = availableMovementTypes('supervisor').map((t) => t.value)
    // Allowed for supervisors:
    expect(vals).toContain('on_sick_leave')
    expect(vals).toContain('on_emergency_leave')
    expect(vals).toContain('request_back_to_duty')
    expect(vals).toContain('awol_confirmed')
    expect(vals).toContain('on_duty_borrowed')
    // Admin-only — must NOT leak to supervisors:
    for (const adminOnly of [
      'assignment_order', 'for_interview', 'for_ojt', 'new_guard',
      'resigned', 'dismissed', 'deceased', 'awol_permanent', 'awol_notice_sent',
      'suspended', 'on_vacation_leave', 'awol_unverified',
    ]) {
      expect(vals).not.toContain(adminOnly)
    }
  })

  it('returns {value,label} pairs with non-empty labels for both audiences', () => {
    for (const audience of ['admin', 'supervisor'] as const) {
      for (const t of availableMovementTypes(audience)) {
        expect(t.value).toBeTruthy()
        expect(t.label).toBeTruthy()
      }
    }
  })
})

describe('canSupervisorFileMovement', () => {
  it('mirrors the supervisor allow-list', () => {
    expect(canSupervisorFileMovement('on_sick_leave')).toBe(true)
    expect(canSupervisorFileMovement('request_back_to_duty')).toBe(true)
    expect(canSupervisorFileMovement('assignment_order')).toBe(false)
    expect(canSupervisorFileMovement('resigned')).toBe(false)
    expect(canSupervisorFileMovement('new_guard')).toBe(false)
    expect(canSupervisorFileMovement('not_a_real_type')).toBe(false)
  })
})

describe('isMovementBlockedForTerminalGuard', () => {
  // The owner's decision table (2026-08-12). Anything operational is blocked
  // against a permanently-out record; a returning guard is re-enrolled as a NEW
  // guard with a NEW guard code, which is why assignment_order is BLOCKED.
  const BLOCKED = [
    'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_maternity_leave',
    'on_paternity_leave', 'on_201_completion_leave', 'on_training_leave', 'on_educational_leave',
    'awol_confirmed', 'awol_notice_sent', 'awol_unverified',
    'suspended', 'under_investigation', 'on_duty_borrowed', 'request_back_to_duty',
    'assignment_order',
  ]
  const ALLOWED = [
    'resigned', 'dismissed', 'backout', 'deceased', 'awol_permanent',
    'new_guard', 'for_interview', 'for_ojt',
  ]

  it('blocks every operational type against each of the five terminal statuses', () => {
    for (const status of EMPLOYEE_INACTIVE_STATUSES) {
      for (const type of BLOCKED) {
        expect(isMovementBlockedForTerminalGuard(type, status)).toBe(true)
      }
    }
  })

  it('blocks assignment_order — re-enrol first, the AO goes on the new record', () => {
    expect(isMovementBlockedForTerminalGuard('assignment_order', 'resigned')).toBe(true)
  })

  it('allows exit corrections and re-enrolment against a terminal record', () => {
    for (const status of EMPLOYEE_INACTIVE_STATUSES) {
      for (const type of ALLOWED) {
        expect(isMovementBlockedForTerminalGuard(type, status)).toBe(false)
      }
    }
  })

  it('allows terminal → terminal (re-recording or correcting an exit)', () => {
    expect(isMovementBlockedForTerminalGuard('deceased', 'resigned')).toBe(false)
    expect(isMovementBlockedForTerminalGuard('resigned', 'dismissed')).toBe(false)
    // dismissed → for_interview is a real re-enrolment pattern ([code removed] [name removed]).
    expect(isMovementBlockedForTerminalGuard('for_interview', 'dismissed')).toBe(false)
  })

  it('blocks nothing for a non-terminal, null, or unknown status', () => {
    for (const status of ['on_duty', 'on_sick_leave', 'awol_confirmed', 'reserve', 'borrowed',
                          'awol_notice_sent', 'office_staff', null, undefined, '']) {
      for (const type of [...BLOCKED, ...ALLOWED]) {
        expect(isMovementBlockedForTerminalGuard(type, status)).toBe(false)
      }
    }
  })

  it('is deny-by-default: an unrecognized type is blocked against a terminal record', () => {
    expect(isMovementBlockedForTerminalGuard('not_a_real_type', 'resigned')).toBe(true)
  })

  it('the allow/block sets partition every canonical movement type', () => {
    // Guard-rail: adding a movement type to MOVEMENT_LABEL without deciding
    // which side it falls on fails HERE rather than silently defaulting.
    const all = Object.keys(MOVEMENT_LABEL).sort()
    expect([...BLOCKED, ...ALLOWED].sort()).toEqual(all)
    expect([...TERMINAL_FILABLE_MOVEMENT_TYPES].sort()).toEqual([...ALLOWED].sort())
    for (const type of all) {
      expect(isMovementBlockedForTerminalGuard(type, 'resigned'))
        .toBe(!TERMINAL_FILABLE_MOVEMENT_TYPES.has(type))
    }
  })
})

describe('terminalGuardBlockMessage', () => {
  it('names the movement, the status, and the re-enrolment route', () => {
    const msg = terminalGuardBlockMessage('on_sick_leave', 'resigned')
    expect(msg).toContain('Sick Leave')
    expect(msg).toContain('Resigned')
    expect(msg).toContain('new guard code')
  })

  it('falls back to the raw keys when either is unmapped', () => {
    const msg = terminalGuardBlockMessage('mystery_type', 'mystery_status')
    expect(msg).toContain('mystery_type')
    expect(msg).toContain('mystery_status')
  })
})

describe('isRequestBlockedForTerminalGuard', () => {
  const REQUEST_TYPES: RequestType[] = [
    'vacation_leave', 'swap_day_off', 'consecutive_day_off', 'transfer',
  ]

  it('blocks all four request types against each of the five terminal statuses', () => {
    // Load-bearing: `materialize_one_request()` (migration
    // 20260812170000_block_materialize_for_terminal_guards.sql) states the rule
    // flatly as "no request type may materialize against a terminal record".
    // That is only exact while every request type maps to a BLOCKED movement
    // type. If this ever goes red, the SQL needs the per-type mapping too.
    for (const requestType of REQUEST_TYPES) {
      for (const status of EMPLOYEE_INACTIVE_STATUSES) {
        expect(isRequestBlockedForTerminalGuard(requestType, status)).toBe(true)
      }
    }
  })

  it('blocks nothing for a non-terminal, null, or unknown status', () => {
    for (const requestType of REQUEST_TYPES) {
      for (const status of ['on_duty', 'reserve', 'on_sick_leave', null, undefined, 'mystery']) {
        expect(isRequestBlockedForTerminalGuard(requestType, status)).toBe(false)
      }
    }
  })

  it('maps every request type to a movement type outside the terminal allow-list', () => {
    // This is the property the SQL leans on. Note that two of the four targets
    // (swap_day_off, consecutive_day_off) are valid `guard_movement_reports`
    // movement types but are deliberately ABSENT from MOVEMENT_LABEL — they are
    // only ever created by request materialization, never hand-filed, so the
    // quick-file picker has no entry for them. They are blocked all the same,
    // via the deny-by-default arm of isMovementBlockedForTerminalGuard.
    for (const requestType of REQUEST_TYPES) {
      expect(TERMINAL_FILABLE_MOVEMENT_TYPES.has(REQUEST_TYPE_TO_MOVEMENT_TYPE[requestType]))
        .toBe(false)
    }
  })
})

describe('terminalGuardRequestBlockMessage', () => {
  it('names the request type, the status, and the re-enrolment route', () => {
    const msg = terminalGuardRequestBlockMessage('vacation_leave', 'dismissed')
    expect(msg).toContain('Vacation Leave')
    expect(msg).toContain('Dismissed')
    expect(msg).toContain('new guard code')
  })

  it('falls back to the raw status key when unmapped', () => {
    expect(terminalGuardRequestBlockMessage('transfer', 'mystery_status'))
      .toContain('mystery_status')
  })
})

describe('availableRequestTypes', () => {
  it('returns the four canonical request types for both audiences', () => {
    const admin = availableRequestTypes('admin').map((t) => t.value)
    const sup = availableRequestTypes('supervisor').map((t) => t.value)
    expect(admin).toEqual(['vacation_leave', 'swap_day_off', 'consecutive_day_off', 'transfer'])
    expect(sup).toEqual(admin)
  })
})
