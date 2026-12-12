import { describe, it, expect } from 'vitest'
import { getRequestRowActionItems, requestTransitionLabel } from '@/lib/guard-requests/row-actions-items'

describe('getRequestRowActionItems', () => {
  it('offers approve/flag/cancel + view/copy for a pending request', () => {
    const keys = getRequestRowActionItems({ status: 'pending' }).map((i) => i.key)
    expect(keys).toEqual(['approved', 'flagged', 'cancelled', 'view', 'copy'])
  })

  it('offers unflag (pending) + cancel for a flagged request', () => {
    const items = getRequestRowActionItems({ status: 'flagged' })
    expect(items.map((i) => i.key)).toEqual(['pending', 'cancelled', 'view', 'copy'])
    const pending = items.find((i) => i.key === 'pending')!
    expect(pending.label).toBe('Return to Pending')
  })

  it('offers undo-approval (pending) + cancel for an approved request', () => {
    const items = getRequestRowActionItems({ status: 'approved' })
    expect(items.map((i) => i.key)).toEqual(['pending', 'cancelled', 'view', 'copy'])
    // Words table (2026-12-11): "Un-flag" and "Move to Pending" are both "Return to Pending".
    const pending = items.find((i) => i.key === 'pending')!
    expect(pending.label).toBe('Return to Pending')
  })

  it('offers only view/copy for a terminal cancelled request', () => {
    const keys = getRequestRowActionItems({ status: 'cancelled' }).map((i) => i.key)
    expect(keys).toEqual(['view', 'copy'])
  })

  it('marks cancel as danger', () => {
    const cancel = getRequestRowActionItems({ status: 'pending' }).find((i) => i.key === 'cancelled')
    expect(cancel?.kind).toBe('danger')
  })
})

describe('requestTransitionLabel', () => {
  // Shared with GuardRequestExpandedPanel's RequestStatusActions — this is
  // the single source of truth both surfaces render through.
  it('labels the pending target "Return to Pending" whatever the row\'s current status', () => {
    expect(requestTransitionLabel('pending', 'flagged')).toBe('Return to Pending')
    expect(requestTransitionLabel('pending', 'approved')).toBe('Return to Pending')
  })

  it('labels the flagged target "Send back for changes"', () => {
    expect(requestTransitionLabel('flagged', 'pending')).toBe('Send back for changes')
  })

  it('labels a non-pending target from its static map', () => {
    expect(requestTransitionLabel('approved', 'pending')).toBe('Approve')
  })
})
