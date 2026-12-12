// __tests__/lib/ddo/email.test.ts
import { describe, it, expect } from 'vitest'
import {
  resolveDdoEmailRecipients,
  buildDdoEmailContent,
  summarizeDdoEmailResults,
  type DdoEmailResult,
} from '@/lib/ddo/email'

describe('resolveDdoEmailRecipients', () => {
  it('returns the address for a valid email', () => {
    expect(resolveDdoEmailRecipients({ email: 'site@client.ph' })).toEqual(['site@client.ph'])
  })
  it('trims surrounding whitespace', () => {
    expect(resolveDdoEmailRecipients({ email: '  site@client.ph  ' })).toEqual(['site@client.ph'])
  })
  it('returns [] for null / blank', () => {
    expect(resolveDdoEmailRecipients({ email: null })).toEqual([])
    expect(resolveDdoEmailRecipients({ email: '' })).toEqual([])
    expect(resolveDdoEmailRecipients({ email: '   ' })).toEqual([])
  })
  it('returns [] for malformed addresses', () => {
    expect(resolveDdoEmailRecipients({ email: 'not-an-email' })).toEqual([])
    expect(resolveDdoEmailRecipients({ email: 'foo@' })).toEqual([])
    expect(resolveDdoEmailRecipients({ email: '@bar.com' })).toEqual([])
    expect(resolveDdoEmailRecipients({ email: 'a b@c.com' })).toEqual([])
    expect(resolveDdoEmailRecipients({ email: 'a@b' })).toEqual([])
  })
})

describe('buildDdoEmailContent', () => {
  const c = buildDdoEmailContent({ detachmentName: 'McDo Ayala', periodLabel: 'June 2026', ddoNo: '2026-06-01-1' })
  it('subject names the detachment and period', () => {
    expect(c.subject).toContain('McDo Ayala')
    expect(c.subject).toContain('June 2026')
  })
  it('html includes the DDO number and detachment', () => {
    expect(c.html).toContain('2026-06-01-1')
    expect(c.html).toContain('McDo Ayala')
  })
})

describe('summarizeDdoEmailResults', () => {
  const results: DdoEmailResult[] = [
    { detachmentId: 'd1', ddoId: 'a1', status: 'sent', to: ['x@y.ph'] },
    { detachmentId: 'd2', ddoId: 'a2', status: 'sent', to: ['z@y.ph'] },
    { detachmentId: 'd3', ddoId: 'a3', status: 'no_recipient' },
    { detachmentId: 'd4', ddoId: 'a4', status: 'disabled', to: ['q@y.ph'] },
    { detachmentId: 'd5', ddoId: 'a5', status: 'failed', error: 'Resend 422: bad' },
  ]
  const s = summarizeDdoEmailResults(results)
  it('buckets each outcome', () => {
    expect(s.sent).toBe(2)
    expect(s.noRecipient).toBe(1)
    expect(s.disabled).toBe(1)
    expect(s.failed).toHaveLength(1)
    expect(s.failed[0]).toEqual({ detachmentId: 'd5', error: 'Resend 422: bad' })
  })
  it('empty input → all zero', () => {
    expect(summarizeDdoEmailResults([])).toEqual({ sent: 0, noRecipient: 0, disabled: 0, pausedCount: 0, pausedByClient: 0, pausedBySite: 0, failed: [] })
  })
})
