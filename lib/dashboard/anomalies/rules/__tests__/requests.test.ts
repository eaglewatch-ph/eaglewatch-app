import { describe, it, expect } from 'vitest'
import { classifyRequest } from '../requests'

const now = Date.parse('2026-05-30T00:00:00Z')
describe('classifyRequest', () => {
  it('flags overdue when pending older than 3 days', () => {
    expect(classifyRequest({ status: 'pending', filed_at: '2026-05-26T00:00:00Z', start_date: '2026-07-01' }, now)).toBe('overdue')
  })
  it('flags near-deadline when start_date < 24h away and still pending', () => {
    expect(classifyRequest({ status: 'pending', filed_at: '2026-05-29T20:00:00Z', start_date: '2026-05-30' }, now)).toBe('near_deadline')
  })
  it('returns none for fresh pending with distant start', () => {
    expect(classifyRequest({ status: 'pending', filed_at: '2026-05-29T20:00:00Z', start_date: '2026-07-01' }, now)).toBe('none')
  })
  it('returns none for non-pending', () => {
    expect(classifyRequest({ status: 'approved', filed_at: '2026-05-01T00:00:00Z', start_date: '2026-05-02' }, now)).toBe('none')
  })
})
