import { describe, it, expect } from 'vitest'
import { requestSwipeActions } from '@/app/dashboard/admin/deployment/guard-request/request-swipe-actions'

describe('requestSwipeActions', () => {
  it('pending → Approve (primary) + Flag (warning, needsReason)', () => {
    const a = requestSwipeActions({ status: 'pending' })
    expect(a.map((x) => x.id)).toEqual(['approved', 'flagged'])
    expect(a[0]).toMatchObject({ to: 'approved', tone: 'primary', label: 'Approve' })
    expect(a[1]).toMatchObject({ to: 'flagged', tone: 'warning', needsReason: true, label: 'Flag' })
  })

  it('flagged → Un-flag (primary) + Cancel (warning)', () => {
    const a = requestSwipeActions({ status: 'flagged' })
    expect(a.map((x) => x.id)).toEqual(['pending', 'cancelled'])
    expect(a[0]).toMatchObject({ to: 'pending', tone: 'primary', label: 'Un-flag' })
    expect(a[1]).toMatchObject({ to: 'cancelled', tone: 'warning', label: 'Cancel' })
  })

  it('approved → [] (forward positive does not exist; undo stays in Actions menu)', () => {
    expect(requestSwipeActions({ status: 'approved' })).toEqual([])
  })

  it('cancelled (terminal) → []', () => {
    expect(requestSwipeActions({ status: 'cancelled' })).toEqual([])
  })
})
