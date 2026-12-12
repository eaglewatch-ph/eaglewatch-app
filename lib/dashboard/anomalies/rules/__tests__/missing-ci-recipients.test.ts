import { describe, it, expect } from 'vitest'
import { filterMissingCiRecipients, type CiDetachmentRow } from '../missing-ci-recipients'

const mkRow = (overrides: Partial<CiDetachmentRow> & { id: string }): CiDetachmentRow => ({
  name: overrides.id,
  client_id: null,
  client_email_recipients: null,
  ...overrides,
})

describe('filterMissingCiRecipients', () => {
  it('includes a site with no own recipients and no client default', () => {
    const rows = [mkRow({ id: 'd1', client_id: 'c1', client_email_recipients: [] })]
    // c1 is NOT in the clientsWithRecipients set → truly missing
    expect(filterMissingCiRecipients(rows, new Set())).toHaveLength(1)
  })

  it('excludes a site that inherits a non-empty client default', () => {
    const rows = [mkRow({ id: 'd2', client_id: 'c1', client_email_recipients: [] })]
    // c1 has a client-level default → site inherits → NOT a gap
    expect(filterMissingCiRecipients(rows, new Set(['c1']))).toHaveLength(0)
  })

  it('excludes a site that has its own recipients configured', () => {
    const rows = [mkRow({ id: 'd3', client_id: 'c1', client_email_recipients: ['ops@corp.com'] })]
    // own recipients present → not missing regardless of client set
    expect(filterMissingCiRecipients(rows, new Set(['c1']))).toHaveLength(0)
    expect(filterMissingCiRecipients(rows, new Set())).toHaveLength(0)
  })

  it('handles a site with null client_id (no client) as still a gap', () => {
    const rows = [mkRow({ id: 'd4', client_id: null, client_email_recipients: [] })]
    // no client → cannot inherit → gap
    expect(filterMissingCiRecipients(rows, new Set(['c1']))).toHaveLength(1)
  })

  it('returns empty when all sites inherit or have own recipients', () => {
    const rows = [
      mkRow({ id: 'd5', client_id: 'c1', client_email_recipients: [] }),   // inherits
      mkRow({ id: 'd6', client_id: null,  client_email_recipients: ['x@y.com'] }), // own
    ]
    expect(filterMissingCiRecipients(rows, new Set(['c1']))).toHaveLength(0)
  })

  it('returns all when none inherit and none have own recipients', () => {
    const rows = [
      mkRow({ id: 'd7', client_id: 'c2', client_email_recipients: [] }),
      mkRow({ id: 'd8', client_id: null,  client_email_recipients: null }),
    ]
    expect(filterMissingCiRecipients(rows, new Set(['c1']))).toHaveLength(2)
  })
})
