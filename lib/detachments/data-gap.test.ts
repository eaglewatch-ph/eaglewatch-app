import { describe, it, expect } from 'vitest'
import { siteInheritsClientRecipients } from './data-gap'

describe('siteInheritsClientRecipients', () => {
  it('a site with empty own recipients but a client in the set is NOT a gap', () => {
    expect(siteInheritsClientRecipients(
      { client_id: 'c1', client_email_recipients: [] }, new Set(['c1']))).toBe(true)
  })
  it('a site whose client is not in the set is still a gap', () => {
    expect(siteInheritsClientRecipients(
      { client_id: 'c2', client_email_recipients: [] }, new Set(['c1']))).toBe(false)
  })
  it('a site with its own recipients is not considered (returns false / handled upstream)', () => {
    expect(siteInheritsClientRecipients(
      { client_id: 'c1', client_email_recipients: ['a@x.com'] }, new Set())).toBe(false)
  })
})
