import { describe, it, expect } from 'vitest'
import {
  STORE_REMEDIATION_FIELDS,
  isActiveStore,
  storeFieldByKey,
  storeMissingFieldsFor,
  storeCompletenessScore,
  storeHasDataGap,
  storeHasInvalidClientEmails,
  storeSiblingRecipientUnion,
  validateStorePatch,
  type StoreRemediationRow,
} from './remediation'

function row(over: Partial<StoreRemediationRow> = {}): StoreRemediationRow {
  return {
    id: 's1',
    name: 'Store A',
    client_id: 'c1',
    status: 'active',
    client_email_recipients: ['ops@client.com'],
    remarks: 'Some remarks',
    ...over,
  }
}

// ---------------------------------------------------------------------------
// isActiveStore
// ---------------------------------------------------------------------------
describe('isActiveStore', () => {
  it('true for active, false for inactive', () => {
    expect(isActiveStore('active')).toBe(true)
    expect(isActiveStore('inactive')).toBe(false)
    expect(isActiveStore('terminated')).toBe(false)
    expect(isActiveStore('')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// STORE_REMEDIATION_FIELDS shape
// ---------------------------------------------------------------------------
describe('STORE_REMEDIATION_FIELDS', () => {
  it('has exactly two entries', () => {
    expect(STORE_REMEDIATION_FIELDS).toHaveLength(2)
  })
  it('has client_email_recipients with editor email-list', () => {
    const f = storeFieldByKey('client_email_recipients')!
    expect(f.key).toBe('client_email_recipients')
    expect(f.label).toBe('Client email recipients')
    expect(f.editor).toBe('email-list')
  })
  it('has remarks with editor text', () => {
    const f = storeFieldByKey('remarks')!
    expect(f.key).toBe('remarks')
    expect(f.label).toBe('Remarks')
    expect(f.editor).toBe('text')
  })
})

// ---------------------------------------------------------------------------
// isMissing predicates per field
// ---------------------------------------------------------------------------
describe('client_email_recipients field isMissing', () => {
  const f = storeFieldByKey('client_email_recipients')!

  it('missing when empty array', () => {
    expect(f.isMissing(row({ client_email_recipients: [] }))).toBe(true)
  })
  it('missing when null', () => {
    expect(f.isMissing(row({ client_email_recipients: null as unknown as string[] }))).toBe(true)
  })
  it('not missing when populated', () => {
    expect(f.isMissing(row({ client_email_recipients: ['a@x.com'] }))).toBe(false)
  })
})

describe('remarks field isMissing', () => {
  const f = storeFieldByKey('remarks')!

  it('missing when null', () => {
    expect(f.isMissing(row({ remarks: null }))).toBe(true)
  })
  it('missing when empty string', () => {
    expect(f.isMissing(row({ remarks: '' }))).toBe(true)
  })
  it('missing when whitespace only', () => {
    expect(f.isMissing(row({ remarks: '   ' }))).toBe(true)
  })
  it('not missing when populated', () => {
    expect(f.isMissing(row({ remarks: 'Some note' }))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// storeMissingFieldsFor
// ---------------------------------------------------------------------------
describe('storeMissingFieldsFor', () => {
  it('returns [] for inactive stores even when all fields are missing', () => {
    const r = row({ status: 'inactive', client_email_recipients: [], remarks: null })
    expect(storeMissingFieldsFor(r)).toEqual([])
  })

  it('returns the right fields for an active store missing both', () => {
    const r = row({ client_email_recipients: [], remarks: null })
    const keys = storeMissingFieldsFor(r).map((f) => f.key)
    expect(keys).toContain('client_email_recipients')
    expect(keys).toContain('remarks')
  })

  it('returns only the missing field when one is present', () => {
    const r = row({ client_email_recipients: ['a@x.com'], remarks: null })
    const keys = storeMissingFieldsFor(r).map((f) => f.key)
    expect(keys).not.toContain('client_email_recipients')
    expect(keys).toContain('remarks')
  })

  it('returns [] when an active store has all fields populated', () => {
    expect(storeMissingFieldsFor(row())).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// storeCompletenessScore
// ---------------------------------------------------------------------------
describe('storeCompletenessScore', () => {
  it('returns 1 for inactive stores regardless of data', () => {
    const r = row({ status: 'inactive', client_email_recipients: [], remarks: null })
    expect(storeCompletenessScore(r)).toBe(1)
  })

  it('returns 0 when both fields are missing for active store', () => {
    const r = row({ client_email_recipients: [], remarks: null })
    expect(storeCompletenessScore(r)).toBe(0)
  })

  it('returns 0.5 when one of two fields is missing', () => {
    const r = row({ client_email_recipients: ['a@x.com'], remarks: null })
    expect(storeCompletenessScore(r)).toBe(0.5)
  })

  it('returns 1 when all fields are present for active store', () => {
    expect(storeCompletenessScore(row())).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// storeHasDataGap
// ---------------------------------------------------------------------------
describe('storeHasDataGap', () => {
  it('true when active store has missing fields', () => {
    expect(storeHasDataGap(row({ remarks: null }))).toBe(true)
  })
  it('false when active store is complete', () => {
    expect(storeHasDataGap(row())).toBe(false)
  })
  it('false for inactive stores even with gaps', () => {
    expect(storeHasDataGap(row({ status: 'inactive', client_email_recipients: [], remarks: null }))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// storeHasInvalidClientEmails
// ---------------------------------------------------------------------------
describe('storeHasInvalidClientEmails', () => {
  it('false when list is empty', () => {
    expect(storeHasInvalidClientEmails(row({ client_email_recipients: [] }))).toBe(false)
  })
  it('false when all emails are valid', () => {
    expect(storeHasInvalidClientEmails(row({ client_email_recipients: ['a@x.com', 'b@y.com'] }))).toBe(false)
  })
  it('true when the list contains a bad entry', () => {
    expect(storeHasInvalidClientEmails(row({ client_email_recipients: ['a@x.com', 'notanemail'] }))).toBe(true)
  })
  it('false when null', () => {
    expect(storeHasInvalidClientEmails(row({ client_email_recipients: null as unknown as string[] }))).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// storeSiblingRecipientUnion
// ---------------------------------------------------------------------------
describe('storeSiblingRecipientUnion', () => {
  const activeRow = (over: Partial<StoreRemediationRow> = {}): StoreRemediationRow =>
    row({ status: 'active', client_id: 'c1', ...over })

  it('returns [] when clientId is null', () => {
    const r = activeRow({ id: 's2', client_email_recipients: ['a@x.com'] })
    expect(storeSiblingRecipientUnion([r], null, 's1')).toEqual([])
  })

  it('excludes the row with the given excludeId (self)', () => {
    const self = activeRow({ id: 's1', client_email_recipients: ['self@x.com'] })
    const sibling = activeRow({ id: 's2', client_email_recipients: ['sibling@x.com'] })
    expect(storeSiblingRecipientUnion([self, sibling], 'c1', 's1')).toEqual(['sibling@x.com'])
  })

  it('excludes rows with a different client_id', () => {
    const other = activeRow({ id: 's2', client_id: 'c2', client_email_recipients: ['other@x.com'] })
    const sibling = activeRow({ id: 's3', client_email_recipients: ['sibling@x.com'] })
    expect(storeSiblingRecipientUnion([other, sibling], 'c1', 's1')).toEqual(['sibling@x.com'])
  })

  it('excludes inactive stores', () => {
    const inactive = activeRow({ id: 's2', status: 'inactive', client_email_recipients: ['inactive@x.com'] })
    const sibling = activeRow({ id: 's3', client_email_recipients: ['active@x.com'] })
    expect(storeSiblingRecipientUnion([inactive, sibling], 'c1', 's1')).toEqual(['active@x.com'])
  })

  it('de-duplicates emails across sibling rows', () => {
    const s2 = activeRow({ id: 's2', client_email_recipients: ['shared@x.com', 'a@x.com'] })
    const s3 = activeRow({ id: 's3', client_email_recipients: ['shared@x.com', 'b@x.com'] })
    const result = storeSiblingRecipientUnion([s2, s3], 'c1', 's1')
    expect(result).toEqual(['a@x.com', 'b@x.com', 'shared@x.com'])
  })

  it('sorts alphabetically', () => {
    const s2 = activeRow({ id: 's2', client_email_recipients: ['z@x.com', 'a@x.com', 'm@x.com'] })
    expect(storeSiblingRecipientUnion([s2], 'c1', 's1')).toEqual(['a@x.com', 'm@x.com', 'z@x.com'])
  })

  it('drops blank entries after trimming', () => {
    const s2 = activeRow({ id: 's2', client_email_recipients: ['  ', 'good@x.com', ''] })
    expect(storeSiblingRecipientUnion([s2], 'c1', 's1')).toEqual(['good@x.com'])
  })

  it('returns [] when no active siblings have recipients', () => {
    const s2 = activeRow({ id: 's2', client_email_recipients: [] })
    const s3 = activeRow({ id: 's3', client_email_recipients: null as unknown as string[] })
    expect(storeSiblingRecipientUnion([s2, s3], 'c1', 's1')).toEqual([])
  })

  it('unions across multiple active sibling rows for the same client', () => {
    const s2 = activeRow({ id: 's2', client_email_recipients: ['hr@c.com'] })
    const s3 = activeRow({ id: 's3', client_email_recipients: ['ops@c.com'] })
    expect(storeSiblingRecipientUnion([s2, s3], 'c1', 's1')).toEqual(['hr@c.com', 'ops@c.com'])
  })
})

// ---------------------------------------------------------------------------
// validateStorePatch
// ---------------------------------------------------------------------------
describe('validateStorePatch', () => {
  it('returns error when patch is empty', () => {
    expect(validateStorePatch({})).toEqual({ error: 'Nothing to update' })
  })

  it('accepts a valid email list, trims entries, drops blanks', () => {
    const result = validateStorePatch({
      client_email_recipients: [' ops@client.com ', '  ', 'hr@client.com'],
    })
    expect(result).toEqual({
      update: { client_email_recipients: ['ops@client.com', 'hr@client.com'] },
    })
  })

  it('rejects a bad email and lists it in the error', () => {
    const result = validateStorePatch({
      client_email_recipients: ['good@x.com', 'bad-email'],
    })
    expect(result).toEqual({ error: 'Not a valid email: bad-email' })
  })

  it('accepts remarks and trims it', () => {
    const result = validateStorePatch({ remarks: '  Some remarks  ' })
    expect(result).toEqual({ update: { remarks: 'Some remarks' } })
  })

  it('converts empty remarks to null', () => {
    const result = validateStorePatch({ remarks: '   ' })
    expect(result).toEqual({ update: { remarks: null } })
  })

  it('converts explicit empty string remarks to null', () => {
    const result = validateStorePatch({ remarks: '' })
    expect(result).toEqual({ update: { remarks: null } })
  })

  it('converts null remarks to null on update', () => {
    const result = validateStorePatch({ remarks: null })
    expect(result).toEqual({ update: { remarks: null } })
  })

  it('accepts a combined valid patch', () => {
    const result = validateStorePatch({
      client_email_recipients: ['a@b.com'],
      remarks: 'New note',
    })
    expect(result).toEqual({
      update: { client_email_recipients: ['a@b.com'], remarks: 'New note' },
    })
  })

  it('deduplicates email recipients', () => {
    const result = validateStorePatch({
      client_email_recipients: ['a@x.com', 'a@x.com', 'b@x.com'],
    })
    expect(result).toEqual({
      update: { client_email_recipients: ['a@x.com', 'b@x.com'] },
    })
  })
})
