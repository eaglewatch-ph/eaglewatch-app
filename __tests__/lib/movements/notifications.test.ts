import { describe, it, expect } from 'vitest'
import {
  recipientsForMovementEvent,
  movementNotificationEventForEdge,
  MOVEMENT_EVENT_TO_KIND,
  shouldNotifyFilerSupervisor,
  filterRegistryFilerRecipients,
} from '@/lib/movements/notifications'

describe('recipientsForMovementEvent', () => {
  it('notifies the filer when the filer is not an admin', () => {
    expect(recipientsForMovementEvent('acknowledged', { filerIsAdmin: false }))
      .toEqual(new Set(['filer']))
    expect(recipientsForMovementEvent('flagged', { filerIsAdmin: false }))
      .toEqual(new Set(['filer']))
  })

  it('notifies no one when the filer is an admin (no self-notify, even for mandatory flagged)', () => {
    expect(recipientsForMovementEvent('flagged', { filerIsAdmin: true }))
      .toEqual(new Set())
    expect(recipientsForMovementEvent('back_to_duty', { filerIsAdmin: true }))
      .toEqual(new Set())
  })
})

describe('movementNotificationEventForEdge', () => {
  it('maps forward acknowledge / flag edges', () => {
    expect(movementNotificationEventForEdge('pending', 'acknowledged')).toBe('acknowledged')
    expect(movementNotificationEventForEdge('needs_review', 'acknowledged')).toBe('acknowledged')
    expect(movementNotificationEventForEdge('pending', 'flagged')).toBe('flagged')
    expect(movementNotificationEventForEdge('needs_review', 'flagged')).toBe('flagged')
  })

  it('maps RBTD approve edges (from pending or flagged only)', () => {
    expect(movementNotificationEventForEdge('pending', 'approved_back_to_duty')).toBe('approved_back_to_duty')
    expect(movementNotificationEventForEdge('flagged', 'approved_back_to_duty')).toBe('approved_back_to_duty')
  })

  it('maps the AO auto-advance edge', () => {
    expect(movementNotificationEventForEdge('approved_back_to_duty', 'back_to_duty')).toBe('back_to_duty')
  })

  it('does NOT fire on reversals / undo / terminal edges', () => {
    expect(movementNotificationEventForEdge('flagged', 'pending')).toBeNull()
    expect(movementNotificationEventForEdge('acknowledged', 'pending')).toBeNull()
    expect(movementNotificationEventForEdge('approved_back_to_duty', 'pending')).toBeNull()
    expect(movementNotificationEventForEdge('back_to_duty', 'approved_back_to_duty')).toBeNull()
    expect(movementNotificationEventForEdge('pending', 'cancelled')).toBeNull()
    expect(movementNotificationEventForEdge('flagged', 'withdrawn')).toBeNull()
    expect(movementNotificationEventForEdge('pending', 'needs_review')).toBeNull()
  })

  it('every event maps to a registered kind', () => {
    expect(MOVEMENT_EVENT_TO_KIND.acknowledged).toBe('movement_acknowledged')
    expect(MOVEMENT_EVENT_TO_KIND.flagged).toBe('movement_flagged')
    expect(MOVEMENT_EVENT_TO_KIND.approved_back_to_duty).toBe('movement_approved_back_to_duty')
    expect(MOVEMENT_EVENT_TO_KIND.back_to_duty).toBe('movement_back_to_duty')
  })
})

describe('shouldNotifyFilerSupervisor', () => {
  it('fires only for the flagged event', () => {
    expect(shouldNotifyFilerSupervisor('flagged', { filerIsAdmin: false, detachmentId: 'd1' })).toBe(true)
    expect(shouldNotifyFilerSupervisor('acknowledged', { filerIsAdmin: false, detachmentId: 'd1' })).toBe(false)
    expect(shouldNotifyFilerSupervisor('approved_back_to_duty', { filerIsAdmin: false, detachmentId: 'd1' })).toBe(false)
    expect(shouldNotifyFilerSupervisor('back_to_duty', { filerIsAdmin: false, detachmentId: 'd1' })).toBe(false)
  })

  it('skips admin filers (no self-notify — admins live in the admin inbox)', () => {
    expect(shouldNotifyFilerSupervisor('flagged', { filerIsAdmin: true, detachmentId: 'd1' })).toBe(false)
  })

  it('skips detachment-less movements (mirrors awol-notify supervisor-notice guard)', () => {
    expect(shouldNotifyFilerSupervisor('flagged', { filerIsAdmin: false, detachmentId: null })).toBe(false)
  })
})

describe('filterRegistryFilerRecipients', () => {
  it('removes the admin filer from a registry-resolved recipient list', () => {
    expect(
      filterRegistryFilerRecipients(['admin-1', 'other-1'], { filerUserId: 'admin-1', filerIsAdmin: true }),
    ).toEqual(['other-1'])
  })

  it('leaves the list untouched when the filer is not an admin', () => {
    expect(
      filterRegistryFilerRecipients(['guard-1', 'other-1'], { filerUserId: 'guard-1', filerIsAdmin: false }),
    ).toEqual(['guard-1', 'other-1'])
  })

  it('keeps other recipients when the admin filer is removed', () => {
    expect(
      filterRegistryFilerRecipients(['admin-1', 'other-1', 'other-2'], { filerUserId: 'admin-1', filerIsAdmin: true }),
    ).toEqual(['other-1', 'other-2'])
  })
})
