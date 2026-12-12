// __tests__/app/manpower-deviation/_shared/status.test.ts
import { describe, it, expect } from 'vitest'
import {
  DEVIATION_STATUS_TAXONOMY,
  DEVIATION_STATUSES,
  DEVIATION_ALLOWED_TRANSITIONS,
  DEVIATION_TRANSITIONS_REQUIRING_REASON,
  DEVIATION_TRANSITIONS_WITH_OPTIONAL_REASON,
} from '@/app/dashboard/admin/manhour/manpower-deviation/_shared/status'

describe('DEVIATION_STATUS_TAXONOMY', () => {
  it('lists pending, approved, denied, audited_approved, voided in display order', () => {
    expect(DEVIATION_STATUS_TAXONOMY.map((t) => t.id)).toEqual([
      'pending', 'approved', 'denied', 'audited_approved', 'voided',
    ])
  })

  it('uses tones: amber, green, slate, blue, slate', () => {
    const byId = Object.fromEntries(DEVIATION_STATUS_TAXONOMY.map((t) => [t.id, t.tone]))
    expect(byId.pending).toBe('pending')
    expect(byId.approved).toBe('approved')
    expect(byId.denied).toBe('cancelled')          // slate
    expect(byId.audited_approved).toBe('info')     // blue
    expect(byId.voided).toBe('cancelled')          // slate
  })

  it('defaultCollapses everything except pending', () => {
    const byId = Object.fromEntries(DEVIATION_STATUS_TAXONOMY.map((t) => [t.id, t]))
    expect(byId.pending.defaultCollapsed).toBeFalsy()
    expect(byId.approved.defaultCollapsed).toBe(true)
    expect(byId.denied.defaultCollapsed).toBe(true)
    expect(byId.audited_approved.defaultCollapsed).toBe(true)
    expect(byId.voided.defaultCollapsed).toBe(true)
  })

  it('DEVIATION_STATUSES mirrors the taxonomy, so a new status cannot be missed', () => {
    expect(DEVIATION_STATUSES).toEqual(DEVIATION_STATUS_TAXONOMY.map((t) => t.id))
  })
})

describe('DEVIATION_ALLOWED_TRANSITIONS', () => {
  it('pending → approved | denied (initial review fork)', () => {
    expect(DEVIATION_ALLOWED_TRANSITIONS.pending).toEqual(expect.arrayContaining(['approved', 'denied']))
    expect(DEVIATION_ALLOWED_TRANSITIONS.pending).toHaveLength(2)
  })

  it('approved is terminal', () => {
    expect(DEVIATION_ALLOWED_TRANSITIONS.approved).toEqual([])
  })

  it('denied → audited_approved (override path; not back to approved directly)', () => {
    expect(DEVIATION_ALLOWED_TRANSITIONS.denied).toEqual(['audited_approved'])
  })

  it('audited_approved is terminal', () => {
    expect(DEVIATION_ALLOWED_TRANSITIONS.audited_approved).toEqual([])
  })

  // 'voided' is written only by a repair migration — never by a reviewer. If a
  // UI path ever transitions INTO it, a system withdrawal becomes
  // indistinguishable from a human decision, which is the whole reason it is
  // not just 'denied'.
  it('voided is terminal and unreachable from the UI', () => {
    expect(DEVIATION_ALLOWED_TRANSITIONS.voided).toEqual([])
    expect(Object.values(DEVIATION_ALLOWED_TRANSITIONS).flat()).not.toContain('voided')
  })
})

describe('reason sets', () => {
  it('requires reason for denied AND audited_approved', () => {
    expect(DEVIATION_TRANSITIONS_REQUIRING_REASON.has('denied')).toBe(true)
    expect(DEVIATION_TRANSITIONS_REQUIRING_REASON.has('audited_approved')).toBe(true)
  })

  it('reason is optional for approved (per-row); does not include pending', () => {
    expect(DEVIATION_TRANSITIONS_WITH_OPTIONAL_REASON.has('approved')).toBe(true)
    expect(DEVIATION_TRANSITIONS_WITH_OPTIONAL_REASON.has('pending')).toBe(false)
  })
})
