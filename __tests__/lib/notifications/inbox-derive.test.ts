import { describe, it, expect } from 'vitest'
import { inTab, badgeEligible, type InboxRow } from '@/lib/notifications/inbox-derive'

const base: InboxRow = {
  id: '1',
  source: 'admin',
  status: 'unread',
  action_required: true,
  read_by_me: false,
  archived: false,
  pending: true,
}

describe('inbox-derive', () => {
  it('action-required tab = action + pending + not archived', () => {
    expect(inTab(base, 'action')).toBe(true)
    expect(inTab({ ...base, pending: false }, 'action')).toBe(false)
    expect(inTab({ ...base, action_required: false }, 'action')).toBe(false)
  })
  it('archived tab', () => {
    expect(inTab({ ...base, archived: true }, 'archived')).toBe(true)
    expect(inTab(base, 'archived')).toBe(false)
  })
  it('all = not archived', () => {
    expect(inTab(base, 'all')).toBe(true)
    expect(inTab({ ...base, archived: true }, 'all')).toBe(false)
  })
  it('badge = unread-by-me ∧ pending ∧ not archived', () => {
    expect(badgeEligible(base)).toBe(true)
    expect(badgeEligible({ ...base, read_by_me: true })).toBe(false)
    expect(badgeEligible({ ...base, pending: false })).toBe(false)
  })
})
