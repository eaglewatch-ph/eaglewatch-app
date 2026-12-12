import { describe, it, expect } from 'vitest'
import { movementSwipeActions } from '@/app/dashboard/admin/deployment/guard-movement/movement-swipe-actions'

describe('movementSwipeActions', () => {
  it('pending (normal) → Acknowledge (primary) + Flag (warning, needsReason)', () => {
    const a = movementSwipeActions({ movement_type: 'transfer', review_status: 'pending' })
    expect(a.map((x) => x.id)).toEqual(['acknowledged', 'flagged'])
    expect(a[0]).toMatchObject({ to: 'acknowledged', tone: 'primary', label: 'Acknowledge' })
    expect(a[1]).toMatchObject({ to: 'flagged', tone: 'warning', needsReason: true, label: 'Flag' })
  })

  it('pending RBTD → Approve (Back to Duty) primary + Flag', () => {
    const a = movementSwipeActions({ movement_type: 'request_back_to_duty', review_status: 'pending' })
    expect(a[0]).toMatchObject({ to: 'approved_back_to_duty', tone: 'primary' })
    expect(a[0].label).toBe('Approve (Back to Duty)')
    expect(a.some((x) => x.to === 'flagged')).toBe(true)
  })

  it('pending on_duty_borrowed → Confirm Borrowed primary + Flag', () => {
    const a = movementSwipeActions({ movement_type: 'on_duty_borrowed', review_status: 'pending' })
    expect(a[0]).toMatchObject({ to: 'borrowed', tone: 'primary', label: 'Confirm Borrowed' })
  })

  it('flagged → Acknowledge primary, no second Flag', () => {
    const a = movementSwipeActions({ movement_type: 'transfer', review_status: 'flagged' })
    expect(a.map((x) => x.id)).toEqual(['acknowledged'])
  })

  it('acknowledged → Flag only (no forward primary)', () => {
    const a = movementSwipeActions({ movement_type: 'transfer', review_status: 'acknowledged' })
    expect(a.map((x) => x.id)).toEqual(['flagged'])
  })

  it('terminal rows return [] (cancelled / withdrawn / deployed)', () => {
    expect(movementSwipeActions({ movement_type: 'transfer', review_status: 'cancelled' })).toEqual([])
    expect(movementSwipeActions({ movement_type: 'transfer', review_status: 'withdrawn' })).toEqual([])
    expect(movementSwipeActions({ movement_type: 'transfer', review_status: 'deployed' })).toEqual([])
  })
})
