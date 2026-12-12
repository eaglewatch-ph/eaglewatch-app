import { describe, expect, it } from 'vitest'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { movementManualTargets, type MovementStatus } from '@/lib/movements/transitions-data'
import { MOVEMENT_STATUS_TAXONOMY } from '@/app/dashboard/admin/deployment/guard-movement/guard-movement-config'
import {
  ACTION_FROM,
  GM_ACTION_TARGET,
  GM_BULK_CAP,
  GM_CHUNK,
  GM_RESOLVE_READ_CAP,
  GM_STATUS_LABEL,
  INCOMPATIBLE_KINDS,
  gmActionForStatus,
  gmRowEligibility,
  type GmRow,
} from '@/lib/movements/bulk-eligibility'
import {
  LEAVE_SWEEP_NOTES_PREFIX,
  ROSTER_IMPORT_NOTES_PREFIX,
  SYSTEM_FILED_AO_PRINT_REFUSAL,
  SYSTEM_FILED_IMPORT_RETURN_REFUSAL,
} from '@/lib/movements/system-filed'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'

const row = (over: Partial<GmRow>): GmRow => ({
  id: 'r1',
  review_status: 'pending',
  movement_type: 'assignment_order',
  rbtd_is_discipline_case: false,
  ...over,
})

describe('constants', () => {
  it('pins the spec values', () => {
    expect(GM_BULK_CAP).toBe(200)
    expect(GM_RESOLVE_READ_CAP).toBe(5000)
    expect(GM_CHUNK).toBe(25)
  })
  it('targets', () => {
    expect(GM_ACTION_TARGET).toEqual({
      acknowledge: 'acknowledged',
      approve_rbtd: 'approved_back_to_duty',
      flag: 'flagged',
      cancel: 'cancelled',
    })
  })
  it('GM_STATUS_LABEL matches the page taxonomy for every rendered section', () => {
    // (the three back-to-duty-request sections carry their own labels; every status-keyed section must match)
    for (const t of MOVEMENT_STATUS_TAXONOMY.filter((e) => e.status === undefined)) expect(GM_STATUS_LABEL[t.id as MovementStatus]).toBe(t.label)
  })
  it('GM_STATUS_LABEL is total over MovementStatus: even the unrendered back_to_duty has a label', () => {
    // (the `Record<MovementStatus, string>` type is the compile-time check; this pins the one non-section entry)
    expect(GM_STATUS_LABEL.back_to_duty).toBe('Back to Duty')
    for (const label of Object.values(GM_STATUS_LABEL)) expect(label.length).toBeGreaterThan(0)
  })
  it('maps a target status back to its action; anything else is null', () => {
    expect(gmActionForStatus('acknowledged')).toBe('acknowledge')
    expect(gmActionForStatus('approved_back_to_duty')).toBe('approve_rbtd')
    expect(gmActionForStatus('flagged')).toBe('flag')
    expect(gmActionForStatus('cancelled')).toBe('cancel')
    expect(gmActionForStatus('withdrawn')).toBeNull()
    expect(gmActionForStatus('pending')).toBeNull()
  })
})

describe('Acknowledge', () => {
  it('a pending AO is eligible from pending', () => {
    expect(gmRowEligibility('acknowledge', row({}))).toEqual({ ok: true, fromStatus: 'pending' })
  })
  it('a pending RBTD is the wrong verb', () => {
    const r = gmRowEligibility('acknowledge', row({ movement_type: 'request_back_to_duty' }))
    expect(r.ok).toBe(false)
  })
  it('a flagged AO is not eligible', () => {
    expect(gmRowEligibility('acknowledge', row({ review_status: 'flagged' })).ok).toBe(false)
  })
  it('a discipline-case RBTD keeps the acknowledged-individually text, ahead of any other reason', () => {
    expect(
      gmRowEligibility('acknowledge', row({ movement_type: 'request_back_to_duty', rbtd_is_discipline_case: true })),
    ).toEqual({ ok: false, reason: 'Discipline-case RBTDs must be acknowledged individually with a written note.' })
  })
  it('names the status when the row is in the wrong section', () => {
    const r = gmRowEligibility('acknowledge', row({ review_status: 'flagged' }))
    expect(r).toEqual({ ok: false, reason: 'Not available from Flagged.' })
  })
  it("names the type + verb when the type cannot take the action", () => {
    const r = gmRowEligibility('acknowledge', row({ movement_type: 'request_back_to_duty' }))
    expect(r).toEqual({
      ok: false,
      reason: `${MOVEMENT_LABEL.request_back_to_duty} can't be acknowledged in bulk.`,
    })
  })
})

describe('Approve RBTDs', () => {
  it('pending and flagged RBTDs are eligible from their own status', () => {
    expect(gmRowEligibility('approve_rbtd', row({ movement_type: 'request_back_to_duty' }))).toEqual({
      ok: true,
      fromStatus: 'pending',
    })
    expect(
      gmRowEligibility('approve_rbtd', row({ movement_type: 'request_back_to_duty', review_status: 'flagged' })),
    ).toEqual({ ok: true, fromStatus: 'flagged' })
  })
  it('a discipline-case RBTD is refused with the approve text', () => {
    expect(
      gmRowEligibility('approve_rbtd', row({ movement_type: 'request_back_to_duty', rbtd_is_discipline_case: true })),
    ).toEqual({ ok: false, reason: 'Discipline-case RBTDs must be approved individually with a written note.' })
  })
  it('a pending AO is not an RBTD', () => {
    expect(gmRowEligibility('approve_rbtd', row({})).ok).toBe(false)
  })
})

describe('Flag and Cancel', () => {
  it('flag: pending only', () => {
    expect(gmRowEligibility('flag', row({}))).toEqual({ ok: true, fromStatus: 'pending' })
    expect(gmRowEligibility('flag', row({ review_status: 'flagged' })).ok).toBe(false)
    expect(gmRowEligibility('flag', row({ review_status: 'acknowledged' })).ok).toBe(false)
  })
  it('cancel: pending / flagged / acknowledged when the type allows it', () => {
    for (const s of ['pending', 'flagged', 'acknowledged'] as MovementStatus[]) {
      const allowed = movementManualTargets('assignment_order', s).includes('cancelled')
      expect(gmRowEligibility('cancel', row({ review_status: s })).ok).toBe(allowed)
    }
    expect(gmRowEligibility('cancel', row({ review_status: 'pending' }))).toEqual({ ok: true, fromStatus: 'pending' })
  })
  it('cancel comes from the canonical map: every visible section it allows is eligible, from its own status', () => {
    // Bulk Cancel used to infer the status and let the transition map decide; it must keep covering
    // needs_review, approved_back_to_duty, deployed and borrowed, not just pending/flagged/acknowledged.
    const cases: Array<[MovementStatus, string]> = [
      ['pending', 'assignment_order'],
      ['needs_review', 'assignment_order'],
      ['flagged', 'assignment_order'],
      ['acknowledged', 'assignment_order'],
      ['approved_back_to_duty', 'request_back_to_duty'],
      ['deployed', 'assignment_order'],
      ['borrowed', 'on_duty_borrowed'],
    ]
    for (const [s, kind] of cases) {
      expect(movementManualTargets(kind, s)).toContain('cancelled') // the map allows it...
      expect(gmRowEligibility('cancel', row({ review_status: s, movement_type: kind }))).toEqual({
        ok: true,
        fromStatus: s, // ...so the row is eligible, run from its own status
      })
    }
  })
  it('cancel: a status the map does not allow cancel from is skipped with the "Not available from" reason', () => {
    expect(gmRowEligibility('cancel', row({ review_status: 'cancelled' }))).toEqual({
      ok: false,
      reason: 'Not available from Cancelled.',
    })
    expect(gmRowEligibility('cancel', row({ review_status: 'withdrawn' }))).toEqual({
      ok: false,
      reason: 'Not available from Withdrawn.',
    })
  })
  it('a discipline-case RBTD is NOT blocked from flag/cancel by the discipline rule', () => {
    const r = gmRowEligibility('flag', row({ movement_type: 'request_back_to_duty', rbtd_is_discipline_case: true }))
    expect(r).toEqual({ ok: true, fromStatus: 'pending' })
  })
})

describe('Print', () => {
  it('assignment_order / for_interview / for_ojt print in ANY status', () => {
    for (const t of ['assignment_order', 'for_interview', 'for_ojt']) {
      for (const s of ['pending', 'deployed', 'cancelled', 'acknowledged', 'withdrawn'] as MovementStatus[]) {
        expect(gmRowEligibility('print', row({ movement_type: t, review_status: s }))).toEqual({
          ok: true,
          fromStatus: s,
        })
      }
    }
  })
  it('anything else is not a printable order', () => {
    expect(gmRowEligibility('print', row({ movement_type: 'request_back_to_duty' }))).toEqual({
      ok: false,
      reason: 'Not a printable order.',
    })
  })
})

describe('INCOMPATIBLE_KINDS (moved from GuardMovementClient, same derivation)', () => {
  const kinds = Object.keys(MOVEMENT_LABEL)
  it('acknowledge', () => {
    expect(INCOMPATIBLE_KINDS.acknowledge).toEqual(
      kinds.filter((k) => !movementManualTargets(k, 'pending').includes('acknowledged')),
    )
    expect(INCOMPATIBLE_KINDS.acknowledge).toContain('request_back_to_duty')
  })
  it('approve_rbtd keeps only request_back_to_duty compatible', () => {
    expect(INCOMPATIBLE_KINDS.approve_rbtd).toEqual(
      kinds.filter((k) => !movementManualTargets(k, 'pending').includes('approved_back_to_duty')),
    )
    expect(INCOMPATIBLE_KINDS.approve_rbtd).not.toContain('request_back_to_duty')
  })
  it('print = every type that is not an AO-like order', () => {
    expect(INCOMPATIBLE_KINDS.print).toEqual(
      kinds.filter((k) => !['assignment_order', 'for_interview', 'for_ojt'].includes(k)),
    )
  })
  it('flag and cancel have no incompatible kinds', () => {
    expect(INCOMPATIBLE_KINDS.flag).toEqual([])
    expect(INCOMPATIBLE_KINDS.cancel).toEqual([])
  })
})

describe('ACTION_FROM', () => {
  it('is exported for Task 7', () => {
    expect(ACTION_FROM.acknowledge).toEqual(['pending'])
    expect(ACTION_FROM.approve_rbtd).toEqual(['pending', 'flagged'])
    expect(ACTION_FROM.flag).toEqual(['pending'])
    expect('cancel' in ACTION_FROM).toBe(false) // Cancel follows the transition map, not a list
  })
})

describe('system-filed rows ([X1], D7h)', () => {
  const importNotes = `${ROSTER_IMPORT_NOTES_PREFIX} (returned to duty)`
  const importReturn = (over: Partial<GmRow> = {}) =>
    row({ submitted_by: SYSTEM_ACTOR_ID, notes: importNotes, movement_type: 'assignment_order', review_status: 'acknowledged', ...over })

  it('print: a roster-import return and the leave sweep\'s order are refused with a per-row reason', () => {
    const e = gmRowEligibility('print', importReturn())
    expect(e).toEqual({ ok: false, reason: SYSTEM_FILED_AO_PRINT_REFUSAL })
    const sweep = gmRowEligibility('print', importReturn({ notes: `${LEAVE_SWEEP_NOTES_PREFIX} leave` }))
    expect(sweep).toEqual({ ok: false, reason: SYSTEM_FILED_AO_PRINT_REFUSAL })
  })

  it('print: a person\'s AO still prints, as does one read without the filer columns', () => {
    expect(gmRowEligibility('print', row({ submitted_by: 'user-1', notes: 'x' })).ok).toBe(true)
    expect(gmRowEligibility('print', row({})).ok).toBe(true)
  })

  it('print: a type with no order keeps its own reason', () => {
    expect(gmRowEligibility('print', row({ movement_type: 'on_sick_leave', submitted_by: SYSTEM_ACTOR_ID, notes: importNotes }))).toEqual({
      ok: false,
      reason: 'Not a printable order.',
    })
  })

  it.each(['acknowledge', 'approve_rbtd', 'flag', 'cancel'] as const)(
    '%s: a roster-import return is refused with the fixed reason, from any section',
    (action) => {
      for (const review_status of ['pending', 'flagged', 'acknowledged', 'deployed'] as const) {
        expect(gmRowEligibility(action, importReturn({ review_status }))).toEqual({
          ok: false,
          reason: SYSTEM_FILED_IMPORT_RETURN_REFUSAL,
        })
      }
    },
  )

  it('the import\'s OUT-movements (same notes, not a return type) and a person\'s prefixed note stay actionable', () => {
    expect(gmRowEligibility('cancel', importReturn({ movement_type: 'on_sick_leave' })).ok).toBe(true)
    expect(gmRowEligibility('cancel', importReturn({ submitted_by: 'user-1' })).ok).toBe(true)
    expect(gmRowEligibility('flag', row({ submitted_by: 'user-1', notes: importNotes })).ok).toBe(true)
  })
})
