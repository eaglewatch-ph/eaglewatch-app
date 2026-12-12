import { describe, it, expect, afterEach } from 'vitest'
import { recipientsFor, LeadRecipientsConfigError } from '@/lib/website-leads/recipients'

const ENV = process.env
afterEach(() => { process.env = { ...ENV } }) // restore

describe('recipientsFor', () => {
  it('throws a config error when no recipient env is set (no personal fallback)', () => {
    // Failure caught: an unset env silently mailing a built-in personal address.
    delete process.env.LEADS_INQUIRY_RECIPIENTS
    delete process.env.LEADS_APPLICATION_RECIPIENTS
    expect(() => recipientsFor('inquiry')).toThrow(LeadRecipientsConfigError)
    expect(() => recipientsFor('inquiry')).toThrow(/LEADS_INQUIRY_RECIPIENTS/)
    expect(() => recipientsFor('application')).toThrow(/LEADS_APPLICATION_RECIPIENTS/)
  })
  it('reads recipients from env (parses + trims a CSV)', () => {
    process.env.LEADS_INQUIRY_RECIPIENTS = ' a+synthetic@example.test , b+synthetic@example.test '
    process.env.LEADS_APPLICATION_RECIPIENTS = 'hr+synthetic@example.test'
    expect(recipientsFor('inquiry')).toEqual(['a+synthetic@example.test', 'b+synthetic@example.test'])
    expect(recipientsFor('application')).toEqual(['hr+synthetic@example.test'])
  })
  it('an empty / whitespace-only env is the same config error, not an empty list', () => {
    process.env.LEADS_APPLICATION_RECIPIENTS = '  ,  '
    expect(() => recipientsFor('application')).toThrow(LeadRecipientsConfigError)
  })
})
