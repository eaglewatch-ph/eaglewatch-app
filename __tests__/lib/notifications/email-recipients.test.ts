import { describe, it, expect } from 'vitest'
import { mergeEmailRecipients } from '@/lib/notifications/email-recipients'

describe('mergeEmailRecipients', () => {
  it('merges profile emails with external emails, deduped + lowercased', () => {
    expect(mergeEmailRecipients(['Ian@Example.com', 'ian@example.com'], ['ops@x.ph', 'IAN@EXAMPLE.COM']))
      .toEqual(['ian@example.com', 'ops@x.ph'])
  })
  it('drops empties', () => {
    expect(mergeEmailRecipients(['', 'a@b.ph'], [' '])).toEqual(['a@b.ph'])
  })
})
