import { describe, it, expect } from 'vitest'
import { MILESTONE_STATUSES, isMilestoneStatus, applicantSmsBody } from '../applicant-comms-content'

describe('applicant-comms-content', () => {
  it('treats interview/hired/rejected as milestones, others not', () => {
    expect([...MILESTONE_STATUSES].sort()).toEqual(['hired', 'interview', 'rejected'])
    expect(isMilestoneStatus('hired')).toBe(true)
    expect(isMilestoneStatus('new')).toBe(false)
    expect(isMilestoneStatus('screening')).toBe(false)
  })

  it('builds a short EN sms body with the friendly label + agency tag', () => {
    const body = applicantSmsBody({ fullName: 'Juan Dela Cruz', statusKey: 'interview', lang: 'en' })
    expect(body).toContain('Eaglewatch')
    expect(body.toLowerCase()).toContain('interview')
    expect(body.length).toBeLessThanOrEqual(160)
  })

  it('builds a FIL body when lang=fil', () => {
    const body = applicantSmsBody({ fullName: 'Juan', statusKey: 'hired', lang: 'fil' })
    expect(body).toContain('Eaglewatch')
    expect(body.length).toBeLessThanOrEqual(160)
  })

  it('falls back to en for an unknown lang', () => {
    const body = applicantSmsBody({ fullName: 'Juan', statusKey: 'rejected', lang: 'tagalog' as any })
    expect(body).toContain('Eaglewatch')
  })
})
