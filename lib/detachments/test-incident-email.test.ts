import { describe, it, expect } from 'vitest'
import { buildTestIncidentPayload } from './test-incident-email'

describe('buildTestIncidentPayload', () => {
  const p = buildTestIncidentPayload({
    detachmentName: 'McDo Ayala', recipients: ['a@x.com', 'a@x.com', 'b@x.com'],
    reportUrl: 'https://app/x', dateISO: '2026-06-24',
  })
  it('labels the email [TEST]', () => {
    expect(p.riskCategory).toBe('TEST')
    expect(p.locationName).toContain('[TEST]')
    expect(p.summaryText).toMatch(/TEST/i)
  })
  it('de-dupes recipients + carries url/date', () => {
    expect(p.recipientEmails).toEqual(['a@x.com', 'b@x.com'])
    expect(p.reportUrl).toBe('https://app/x')
    expect(p.incidentDate).toBe('2026-06-24')
  })
})
