import { describe, it, expect } from 'vitest'
import {
  INQUIRY_ALLOWED, APPLICATION_ALLOWED,
  isAllowedInquiryTransition, isAllowedApplicationTransition,
  INQUIRY_TERMINAL, APPLICATION_TERMINAL, TRANSITIONS_REQUIRING_REASON,
  type InquiryStatus, type ApplicationStatus,
} from '@/lib/website-leads/transitions'

describe('inquiry funnel', () => {
  it('allows the forward pipeline', () => {
    expect(isAllowedInquiryTransition('new', 'contacted')).toBe(true)
    expect(isAllowedInquiryTransition('contacted', 'qualified')).toBe(true)
    expect(isAllowedInquiryTransition('qualified', 'quoted')).toBe(true)
    expect(isAllowedInquiryTransition('quoted', 'won')).toBe(true)
    expect(isAllowedInquiryTransition('quoted', 'lost')).toBe(true)
  })
  it('blocks skips and backwards-from-terminal', () => {
    expect(isAllowedInquiryTransition('new', 'won')).toBe(false)
    expect(isAllowedInquiryTransition('won', 'contacted')).toBe(false)
    expect(isAllowedInquiryTransition('lost', 'new')).toBe(false)
  })
  it('marks won/lost terminal', () => {
    expect(INQUIRY_TERMINAL.has('won')).toBe(true)
    expect(INQUIRY_TERMINAL.has('lost')).toBe(true)
    expect(INQUIRY_ALLOWED.won.size).toBe(0)
    expect(INQUIRY_ALLOWED.lost.size).toBe(0)
  })
})

describe('application funnel', () => {
  it('allows the forward pipeline', () => {
    expect(isAllowedApplicationTransition('new', 'screening')).toBe(true)
    expect(isAllowedApplicationTransition('screening', 'interview')).toBe(true)
    expect(isAllowedApplicationTransition('interview', 'hired')).toBe(true)
    expect(isAllowedApplicationTransition('interview', 'rejected')).toBe(true)
  })
  it('marks hired/rejected terminal', () => {
    expect(APPLICATION_TERMINAL.has('hired')).toBe(true)
    expect(APPLICATION_ALLOWED.hired.size).toBe(0)
    expect(APPLICATION_ALLOWED.rejected.size).toBe(0)
  })
})

describe('reason-required terminals', () => {
  it('requires a reason for lost + rejected', () => {
    expect(TRANSITIONS_REQUIRING_REASON.has('lost')).toBe(true)
    expect(TRANSITIONS_REQUIRING_REASON.has('rejected')).toBe(true)
    expect(TRANSITIONS_REQUIRING_REASON.has('won')).toBe(false)
  })
})
