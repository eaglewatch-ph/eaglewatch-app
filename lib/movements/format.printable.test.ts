// [X1] The row-based printable predicates: a system-filed assignment order has no paperwork, anything else is as before.
import { describe, expect, it } from 'vitest'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'
import { LEAVE_SWEEP_NOTES_PREFIX, ROSTER_IMPORT_NOTES_PREFIX } from './system-filed'
import { isPrintableForReview, isPrintableForReviewRow, isPrintableMovement, isPrintableRow } from './format'

const importReturn = { submitted_by: SYSTEM_ACTOR_ID, notes: `${ROSTER_IMPORT_NOTES_PREFIX} (returned to duty)`, movement_type: 'assignment_order' }
const sweepAo = { submitted_by: SYSTEM_ACTOR_ID, notes: `${LEAVE_SWEEP_NOTES_PREFIX} leave`, movement_type: 'assignment_order' }
const personAo = { submitted_by: 'user-1', notes: 'Posted to Alpha', movement_type: 'assignment_order' }

describe('isPrintableRow', () => {
  it('a person\'s AO / interview / OJT order prints', () => {
    expect(isPrintableRow(personAo)).toBe(true)
    expect(isPrintableRow({ ...personAo, movement_type: 'for_interview' })).toBe(true)
    expect(isPrintableRow({ ...personAo, movement_type: 'for_ojt' })).toBe(true)
  })
  it('a roster-import return and the leave sweep\'s order do not', () => {
    expect(isPrintableRow(importReturn)).toBe(false)
    expect(isPrintableRow(sweepAo)).toBe(false)
  })
  it('a type with no order never prints, system-filed or not', () => {
    expect(isPrintableRow({ ...personAo, movement_type: 'on_sick_leave' })).toBe(false)
    expect(isPrintableRow({ submitted_by: SYSTEM_ACTOR_ID, notes: ROSTER_IMPORT_NOTES_PREFIX, movement_type: 'on_sick_leave' })).toBe(false)
  })
  it('a row read without submitted_by is a person\'s (type decides)', () => {
    expect(isPrintableRow({ movement_type: 'assignment_order' })).toBe(true)
    expect(isPrintableRow({ movement_type: 'on_duty_borrowed' })).toBe(false)
  })
  it('agrees with the type-only predicate for every non-system-filed row', () => {
    for (const t of ['assignment_order', 'for_interview', 'for_ojt', 'on_sick_leave', 'awol', 'on_duty_borrowed']) {
      expect(isPrintableRow({ movement_type: t, submitted_by: 'user-1' })).toBe(isPrintableMovement(t))
    }
  })
})

describe('isPrintableForReviewRow', () => {
  it('also hides void orders, like isPrintableForReview', () => {
    for (const status of ['pending', 'deployed', 'acknowledged', 'flagged', 'needs_review']) {
      expect(isPrintableForReviewRow({ ...personAo, review_status: status })).toBe(isPrintableForReview('assignment_order', status))
      expect(isPrintableForReviewRow({ ...personAo, review_status: status })).toBe(true)
    }
    expect(isPrintableForReviewRow({ ...personAo, review_status: 'cancelled' })).toBe(false)
    expect(isPrintableForReviewRow({ ...personAo, review_status: 'withdrawn' })).toBe(false)
  })
  it('hides a system-filed AO in every status', () => {
    for (const status of ['pending', 'deployed', 'acknowledged', 'cancelled']) {
      expect(isPrintableForReviewRow({ ...importReturn, review_status: status })).toBe(false)
    }
  })
})
