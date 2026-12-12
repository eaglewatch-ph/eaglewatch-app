import { describe, it, expect } from 'vitest'
import { deriveBorrowedState, returnCountdownLabel, isLoanOverdue, borrowedUrgency, needsPlacementReview, borrowedOverdueNotice } from './borrowed'

describe('deriveBorrowedState', () => {
  it('Active when no returned_at and not past expected_return', () => {
    expect(deriveBorrowedState({ returned_at: null, expected_return: '2026-06-10' }, '2026-06-03')).toBe('active')
  })
  it('Overdue when active and today > expected_return', () => {
    expect(deriveBorrowedState({ returned_at: null, expected_return: '2026-06-01' }, '2026-06-03')).toBe('overdue')
  })
  it('Active on the last day (today == expected_return)', () => {
    expect(deriveBorrowedState({ returned_at: null, expected_return: '2026-06-03' }, '2026-06-03')).toBe('active')
  })
  it('Returned when returned_at set', () => {
    expect(deriveBorrowedState({ returned_at: '2026-06-02T00:00:00Z', expected_return: '2026-06-10' }, '2026-06-03')).toBe('returned')
  })
})

describe('isLoanOverdue', () => {
  it('true only when today strictly after expected_return and not returned', () => {
    expect(isLoanOverdue({ returned_at: null, expected_return: '2026-06-02' }, '2026-06-03')).toBe(true)
    expect(isLoanOverdue({ returned_at: null, expected_return: '2026-06-03' }, '2026-06-03')).toBe(false)
    expect(isLoanOverdue({ returned_at: '2026-06-04T00:00:00Z', expected_return: '2026-06-02' }, '2026-06-03')).toBe(false)
  })
})

describe('borrowedUrgency', () => {
  it('buckets returned / overdue / soon / normal', () => {
    expect(borrowedUrgency({ returned_at: '2026-06-02T00:00:00Z', expected_return: '2026-06-10' }, '2026-06-03')).toBe('returned')
    expect(borrowedUrgency({ returned_at: null, expected_return: '2026-06-01' }, '2026-06-03')).toBe('overdue')
    expect(borrowedUrgency({ returned_at: null, expected_return: '2026-06-03' }, '2026-06-03')).toBe('soon') // last day
    expect(borrowedUrgency({ returned_at: null, expected_return: '2026-06-04' }, '2026-06-03')).toBe('soon') // 1 day left
    expect(borrowedUrgency({ returned_at: null, expected_return: '2026-06-06' }, '2026-06-03')).toBe('normal')
  })
})

describe('returnCountdownLabel', () => {
  it('renders days-left / overdue / returned', () => {
    expect(returnCountdownLabel({ returned_at: null, expected_return: '2026-06-06' }, '2026-06-03')).toBe('3 days left')
    expect(returnCountdownLabel({ returned_at: null, expected_return: '2026-06-04' }, '2026-06-03')).toBe('1 day left')
    expect(returnCountdownLabel({ returned_at: null, expected_return: '2026-06-03' }, '2026-06-03')).toBe('Last day')
    expect(returnCountdownLabel({ returned_at: null, expected_return: '2026-06-01' }, '2026-06-03')).toBe('Overdue 2d')
    expect(returnCountdownLabel({ returned_at: '2026-06-02T00:00:00Z', expected_return: '2026-06-10' }, '2026-06-03')).toBe('Returned')
  })
})

describe('needsPlacementReview (#1907)', () => {
  const returned = { returned_at: '2026-06-02T00:00:00Z', prior_detachment_id: 'home', return_status_audit_id: null }
  it('a returned loan whose guard is still borrowed, or not at the prior detachment, offers the shortcut', () => {
    expect(needsPlacementReview(returned, { status: 'borrowed', detachmentId: 'home' })).toBe(true)
    expect(needsPlacementReview(returned, { status: 'on_duty', detachmentId: 'elsewhere' })).toBe(true)
    expect(needsPlacementReview(returned, { status: 'on_sick_leave', detachmentId: 'borrowing' })).toBe(true)
  })
  it('not when the guard is back home on duty, the loan is open, the state is unknown or the guard has left for good', () => {
    expect(needsPlacementReview(returned, { status: 'on_duty', detachmentId: 'home' })).toBe(false)
    expect(needsPlacementReview({ ...returned, returned_at: null }, { status: 'borrowed', detachmentId: 'x' })).toBe(false)
    expect(needsPlacementReview(returned, undefined)).toBe(false)
    expect(needsPlacementReview(returned, { status: 'resigned', detachmentId: 'x' })).toBe(false)
  })
  it('a loan whose own return moved the guard (link set) never flags a guard who is placed, however history moved on later', () => {
    const linked = { ...returned, return_status_audit_id: 42 }
    expect(needsPlacementReview(linked, { status: 'on_duty', detachmentId: 'elsewhere' })).toBe(false) // transferred after a proper restore
    expect(needsPlacementReview(linked, { status: 'borrowed', detachmentId: 'borrowing' })).toBe(false) // on a NEW loan today
    expect(needsPlacementReview(linked, { status: 'on_sick_leave', detachmentId: 'home' })).toBe(false)
    expect(needsPlacementReview({ ...linked, return_status_audit_id: '42' }, { status: 'on_duty', detachmentId: 'elsewhere' })).toBe(false)
  })
  it('a linked loan keeps the shortcut when the guard has no detachment (the store-closed unassign path links the flip but leaves the guard unplaced)', () => {
    const linked = { ...returned, return_status_audit_id: 42 }
    expect(needsPlacementReview(linked, { status: 'on_duty', detachmentId: null })).toBe(true)
    expect(needsPlacementReview(linked, { status: 'resigned', detachmentId: null })).toBe(false)
  })
})

describe('borrowedOverdueNotice (Out Guards header line)', () => {
  const BASE = '/dashboard/admin/deployment/guard-movement/borrowed?filter=overdue'
  it('says nothing for zero (never "0 borrowed guards overdue")', () => {
    expect(borrowedOverdueNotice(0, null)).toBeNull()
  })
  it('singular and plural wording, linking to the overdue loans', () => {
    expect(borrowedOverdueNotice(1, null)).toEqual({ text: '1 borrowed guard overdue →', href: BASE })
    expect(borrowedOverdueNotice(3, null)?.text).toBe('3 borrowed guards overdue →')
  })
  it('keeps the detachment filter in the link', () => {
    expect(borrowedOverdueNotice(3, 'd-1')?.href).toBe(BASE + '&det=d-1')
  })
})
