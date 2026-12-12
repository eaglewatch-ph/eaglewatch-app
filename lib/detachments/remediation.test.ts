import { describe, it, expect } from 'vitest'
import {
  REMEDIATION_FIELDS, isActiveStatus, parseEmailList, invalidEmails,
  hasInvalidClientEmails, missingFieldsFor, fieldByKey, validatePatch,
  siblingRecipientUnion, shouldNudgeMissingRecipients, detachmentEmailCollidesWithClient, type RemediationRow,
  completenessScore, completenessMeta, hasDataGap, aggregateIncidentMeta,
} from './remediation'
import { resolveCiRecipients } from './ci-recipients'
import { TERMINATION_COPY } from './termination'

function row(over: Partial<RemediationRow> = {}): RemediationRow {
  return {
    id: 'd1', name: 'Site A', status: 'operational', client_id: 'c1',
    client_email_recipients: ['ops@client.com'], contact_number: '0917',
    email: 'site@x.com', primary_contact: 'Juan', start_date: '2026-01-01',
    end_date: null, address_1: '1 Main St', latitude: 14.5, longitude: 121.0,
    hasIdof: true, incidentCount: 0, ...over,
  }
}

describe('isActiveStatus', () => {
  it('treats operational + single_post as active', () => {
    expect(isActiveStatus('operational')).toBe(true)
    expect(isActiveStatus('single_post')).toBe(true)
    expect(isActiveStatus('terminated')).toBe(false)
  })
})

describe('parseEmailList / invalidEmails', () => {
  it('splits on commas, semicolons, newlines and trims', () => {
    expect(parseEmailList('a@x.com, b@x.com;c@x.com\nd@x.com')).toEqual(
      ['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com'])
  })
  it('drops blanks', () => {
    expect(parseEmailList(' , a@x.com , ')).toEqual(['a@x.com'])
  })
  it('flags entries without a valid email shape', () => {
    expect(invalidEmails(['a@x.com', 'nope', 'b@x'])).toEqual(['nope', 'b@x'])
  })
})

describe('client_email_recipients field', () => {
  const f = fieldByKey('client_email_recipients')!
  it('is missing when null or empty', () => {
    expect(f.isMissing(row({ client_email_recipients: [] }))).toBe(true)
    expect(f.isMissing(row({ client_email_recipients: null as unknown as string[] }))).toBe(true)
  })
  it('is not missing when populated', () => {
    expect(f.isMissing(row({ client_email_recipients: ['a@x.com'] }))).toBe(false)
  })
})

describe('hasInvalidClientEmails', () => {
  it('true only when non-empty AND contains a bad entry', () => {
    expect(hasInvalidClientEmails(row({ client_email_recipients: [] }))).toBe(false)
    expect(hasInvalidClientEmails(row({ client_email_recipients: ['a@x.com'] }))).toBe(false)
    expect(hasInvalidClientEmails(row({ client_email_recipients: ['a@x.com', 'oops'] }))).toBe(true)
  })
})

describe('text/date predicates', () => {
  it('contact_number missing when blank/whitespace', () => {
    const f = fieldByKey('contact_number')!
    expect(f.isMissing(row({ contact_number: '   ' }))).toBe(true)
    expect(f.isMissing(row({ contact_number: '0917' }))).toBe(false)
  })
  it('start_date missing when null', () => {
    const f = fieldByKey('start_date')!
    expect(f.isMissing(row({ start_date: null }))).toBe(true)
  })
  it('idof missing when hasIdof is false', () => {
    const f = fieldByKey('idof')!
    expect(f.isMissing(row({ hasIdof: false }))).toBe(true)
    expect(f.isMissing(row({ hasIdof: true }))).toBe(false)
  })
  it('coordinates missing when either lat or lng is null', () => {
    const f = fieldByKey('coordinates')!
    expect(f.isMissing(row({ latitude: null }))).toBe(true)
    expect(f.isMissing(row({ longitude: null }))).toBe(true)
    expect(f.isMissing(row({ latitude: 14.5, longitude: 121.0 }))).toBe(false)
  })
})

describe('missingFieldsFor (by-site)', () => {
  it('only returns active-scope fields for an active site', () => {
    const keys = missingFieldsFor(row({
      status: 'operational', contact_number: '', start_date: null, email: '',
    })).map((f) => f.key)
    expect(keys).toContain('contact_number')
    expect(keys).toContain('start_date')
    expect(keys).toContain('email')
    expect(keys).not.toContain('end_date') // terminated-scope only
  })
  it('only returns end_date for a terminated site', () => {
    const keys = missingFieldsFor(row({
      status: 'terminated', end_date: null, contact_number: '',
    })).map((f) => f.key)
    expect(keys).toEqual(['end_date'])
  })
})

describe('REMEDIATION_FIELDS shape', () => {
  it('every link-out field provides hrefFor', () => {
    for (const f of REMEDIATION_FIELDS.filter((x) => x.editor === 'link-out')) {
      expect(typeof f.hrefFor).toBe('function')
    }
  })
})

describe('validatePatch', () => {
  it('returns error when patch is empty', () => {
    expect(validatePatch({})).toEqual({ error: 'Nothing to update' })
  })

  it('trims text fields and converts empty to null', () => {
    const result = validatePatch({ contact_number: '  09171234567  ', email: '  ' })
    expect(result).toEqual({ update: { contact_number: '09171234567', email: null } })
  })

  it('allows all TEXT_KEYS', () => {
    const patch = { contact_number: '09171234567', email: 'b', primary_contact: 'c', address_1: 'd' }
    const result = validatePatch(patch)
    expect(result).toEqual({ update: { contact_number: '09171234567', email: 'b', primary_contact: 'c', address_1: 'd' } })
  })

  it('accepts a valid date and keeps it', () => {
    const result = validatePatch({ start_date: '2026-01-15' })
    expect(result).toEqual({ update: { start_date: '2026-01-15' } })
  })

  it('converts empty date string to null (start_date)', () => {
    const result = validatePatch({ start_date: '   ' })
    expect(result).toEqual({ update: { start_date: null } })
  })

  it('refuses to clear a termination date — blank or whitespace', () => {
    expect(validatePatch({ end_date: '' })).toEqual({ error: TERMINATION_COPY.cantClear })
    expect(validatePatch({ end_date: '   ' })).toEqual({ error: TERMINATION_COPY.cantClear })
    expect(validatePatch({ end_date: null })).toEqual({ error: TERMINATION_COPY.cantClear })
  })

  it('keeps a real termination date', () => {
    expect(validatePatch({ end_date: '2026-09-01' })).toEqual({ update: { end_date: '2026-09-01' } })
  })

  it('rejects an invalid date string', () => {
    const result = validatePatch({ start_date: 'not-a-date' })
    expect(result).toEqual({ error: 'Invalid date for start_date' })
  })

  it('rejects parseable-but-invalid dates (non-leap year Feb 29)', () => {
    const result = validatePatch({ start_date: '2023-02-29' })
    expect(result).toEqual({ error: 'Invalid date for start_date' })
  })

  it('accepts a real leap-year date (2024-02-29)', () => {
    const result = validatePatch({ start_date: '2024-02-29' })
    expect(result).toEqual({ update: { start_date: '2024-02-29' } })
  })

  it('accepts a normal valid date (round-trip does not reject good dates)', () => {
    const result = validatePatch({ start_date: '2026-01-15' })
    expect(result).toEqual({ update: { start_date: '2026-01-15' } })
  })

  it('accepts a valid email list, trims entries, drops blanks', () => {
    const result = validatePatch({ client_email_recipients: [' ops@client.com ', '  ', 'hr@client.com'] })
    expect(result).toEqual({ update: { client_email_recipients: ['ops@client.com', 'hr@client.com'] } })
  })

  it('rejects a bad email and lists it in the error', () => {
    const result = validatePatch({ client_email_recipients: ['good@x.com', 'bad-email'] })
    expect(result).toEqual({ error: 'Not a valid email: bad-email' })
  })

  it('accepts a mixed valid patch and returns the combined update map', () => {
    const patch = { contact_number: '09171234567', start_date: '2026-03-01', client_email_recipients: ['a@b.com'] }
    const result = validatePatch(patch)
    expect(result).toEqual({ update: { contact_number: '09171234567', start_date: '2026-03-01', client_email_recipients: ['a@b.com'] } })
  })

  it('does not include keys not in TEXT_KEYS or DATE_KEYS', () => {
    // Unknown keys are silently ignored; only allow-listed keys appear in update
    const result = validatePatch({ contact_number: '09171234567', rogue_field: 'y' } as any)
    const update = (result as { update: Record<string, unknown> }).update
    expect(update).toHaveProperty('contact_number', '09171234567')
    expect(update).not.toHaveProperty('rogue_field')
  })
})

describe('siblingRecipientUnion', () => {
  const activeRow = (over: Partial<RemediationRow> = {}): RemediationRow =>
    row({ status: 'operational', client_id: 'c1', ...over })

  it('returns [] when clientId is null', () => {
    const r = activeRow({ id: 'd2', client_email_recipients: ['a@x.com'] })
    expect(siblingRecipientUnion([r], null, 'd1')).toEqual([])
  })

  it('excludes the row with the given excludeId', () => {
    const self = activeRow({ id: 'd1', client_email_recipients: ['self@x.com'] })
    const sibling = activeRow({ id: 'd2', client_email_recipients: ['sibling@x.com'] })
    expect(siblingRecipientUnion([self, sibling], 'c1', 'd1')).toEqual(['sibling@x.com'])
  })

  it('excludes rows with a different client_id', () => {
    const other = activeRow({ id: 'd2', client_id: 'c2', client_email_recipients: ['other@x.com'] })
    const sibling = activeRow({ id: 'd3', client_email_recipients: ['sibling@x.com'] })
    expect(siblingRecipientUnion([other, sibling], 'c1', 'd1')).toEqual(['sibling@x.com'])
  })

  it('excludes rows with a non-active status', () => {
    const terminated = activeRow({ id: 'd2', status: 'terminated', client_email_recipients: ['t@x.com'] })
    const sibling = activeRow({ id: 'd3', client_email_recipients: ['s@x.com'] })
    expect(siblingRecipientUnion([terminated, sibling], 'c1', 'd1')).toEqual(['s@x.com'])
  })

  it('de-duplicates emails across sibling rows', () => {
    const d2 = activeRow({ id: 'd2', client_email_recipients: ['shared@x.com', 'a@x.com'] })
    const d3 = activeRow({ id: 'd3', client_email_recipients: ['shared@x.com', 'b@x.com'] })
    const result = siblingRecipientUnion([d2, d3], 'c1', 'd1')
    expect(result).toEqual(['a@x.com', 'b@x.com', 'shared@x.com'])
  })

  it('sorts alphabetically', () => {
    const d2 = activeRow({ id: 'd2', client_email_recipients: ['z@x.com', 'a@x.com', 'm@x.com'] })
    expect(siblingRecipientUnion([d2], 'c1', 'd1')).toEqual(['a@x.com', 'm@x.com', 'z@x.com'])
  })

  it('drops blank entries after trimming', () => {
    const d2 = activeRow({ id: 'd2', client_email_recipients: ['  ', 'good@x.com', ''] })
    expect(siblingRecipientUnion([d2], 'c1', 'd1')).toEqual(['good@x.com'])
  })

  it('returns [] when no siblings have recipients', () => {
    const d2 = activeRow({ id: 'd2', client_email_recipients: [] })
    const d3 = activeRow({ id: 'd3', client_email_recipients: null as unknown as string[] })
    expect(siblingRecipientUnion([d2, d3], 'c1', 'd1')).toEqual([])
  })

  it('unions across multiple active sibling rows same client', () => {
    const d2 = activeRow({ id: 'd2', client_email_recipients: ['hr@c.com'] })
    const d3 = activeRow({ id: 'd3', status: 'single_post', client_email_recipients: ['ops@c.com'] })
    expect(siblingRecipientUnion([d2, d3], 'c1', 'd1')).toEqual(['hr@c.com', 'ops@c.com'])
  })
})

describe('validatePatch — contact_number phone validation', () => {
  it('rejects a malformed mobile', () => {
    const r = validatePatch({ contact_number: '0917123' })
    expect('error' in r && r.error).toMatch(/valid PH phone/)
  })
  it('canonicalizes a valid mobile', () => {
    const r = validatePatch({ contact_number: '+639171234567' })
    expect('update' in r && r.update.contact_number).toBe('09171234567')
  })
  it('passes a landline through trimmed', () => {
    const r = validatePatch({ contact_number: ' (02) 8888-0000 ' })
    expect('update' in r && r.update.contact_number).toBe('(02) 8888-0000')
  })
  it('blanks contact_number to null', () => {
    const r = validatePatch({ contact_number: '   ' })
    expect('update' in r && r.update.contact_number).toBeNull()
  })
})

describe('shouldNudgeMissingRecipients', () => {
  it('true for an active site with no recipients', () => {
    expect(shouldNudgeMissingRecipients({ status: 'operational', client_email_recipients: [] })).toBe(true)
    expect(shouldNudgeMissingRecipients({ status: 'single_post', client_email_recipients: null })).toBe(true)
  })
  it('false when recipients present', () => {
    expect(shouldNudgeMissingRecipients({ status: 'operational', client_email_recipients: ['a@x.com'] })).toBe(false)
  })
  it('false for a terminated site', () => {
    expect(shouldNudgeMissingRecipients({ status: 'terminated', client_email_recipients: [] })).toBe(false)
  })
})

describe('detachmentEmailCollidesWithClient', () => {
  it('flags when the detachment email also appears in client recipients', () => {
    expect(detachmentEmailCollidesWithClient({ email: 'site@x.com', client_email_recipients: ['site@x.com'] })).toBe(true)
  })
  it('is case-insensitive and trims whitespace', () => {
    expect(detachmentEmailCollidesWithClient({ email: '  Site@X.com ', client_email_recipients: ['site@x.com'] })).toBe(true)
    expect(detachmentEmailCollidesWithClient({ email: 'site@x.com', client_email_recipients: ['  SITE@x.com  '] })).toBe(true)
  })
  it('does not flag when the detachment email is absent from recipients', () => {
    expect(detachmentEmailCollidesWithClient({ email: 'site@x.com', client_email_recipients: ['client@y.com'] })).toBe(false)
  })
  it('never collides on a blank/null email', () => {
    expect(detachmentEmailCollidesWithClient({ email: '', client_email_recipients: ['client@y.com'] })).toBe(false)
    expect(detachmentEmailCollidesWithClient({ email: null, client_email_recipients: ['client@y.com'] })).toBe(false)
  })
  it('does not flag against an empty/null recipients list', () => {
    expect(detachmentEmailCollidesWithClient({ email: 'site@x.com', client_email_recipients: [] })).toBe(false)
    expect(detachmentEmailCollidesWithClient({ email: 'site@x.com', client_email_recipients: null })).toBe(false)
  })
})

describe('completenessScore', () => {
  it('is 1 for a fully-populated active site', () => {
    expect(completenessScore(row())).toBe(1)
  })
  it('counts only the 8 active-scope fields (end_date ignored)', () => {
    expect(completenessScore(row({ contact_number: '' }))).toBeCloseTo(7 / 8)
    expect(completenessScore(row({ end_date: null }))).toBe(1)
  })
  it('uses the terminated scope (1 field) for a terminated site', () => {
    expect(completenessScore(row({ status: 'terminated', end_date: '2026-01-01' }))).toBe(1)
    expect(completenessScore(row({ status: 'terminated', end_date: null }))).toBe(0)
  })
})

describe('completenessMeta', () => {
  it('emerald/ok at 100%', () => {
    const m = completenessMeta(1)
    expect(m.pct).toBe(100)
    expect(m.tone).toBe('ok')
  })
  it('amber/warn below the full bar', () => {
    expect(completenessMeta(7 / 8).tone).toBe('warn')
    expect(completenessMeta(7 / 8).pct).toBe(88)
    expect(completenessMeta(0).tone).toBe('warn')
  })
})

describe('hasDataGap', () => {
  it('true when any in-scope field is missing', () => {
    expect(hasDataGap(row({ email: '' }))).toBe(true)
  })
  it('false when complete', () => {
    expect(hasDataGap(row())).toBe(false)
  })
})

describe('aggregateIncidentMeta', () => {
  it('tallies count, latest incident date, and most-recent email error per detachment', () => {
    const m = aggregateIncidentMeta([
      { detachment_id: 'd1', incident_date: '2026-01-01T00:00:00Z', last_emailed_at: '2026-01-02T00:00:00Z', last_email_error: null },
      { detachment_id: 'd1', incident_date: '2026-03-01T00:00:00Z', last_emailed_at: '2026-03-05T00:00:00Z', last_email_error: 'bounced: bad address' },
      { detachment_id: 'd1', incident_date: '2026-02-01T00:00:00Z', last_emailed_at: null, last_email_error: null },
      { detachment_id: null, incident_date: '2026-01-01T00:00:00Z', last_emailed_at: null, last_email_error: null },
    ])
    const d1 = m.get('d1')!
    expect(d1.count).toBe(3)
    expect(d1.lastIncidentDate).toBe('2026-03-01T00:00:00Z')
    expect(d1.lastEmailedAt).toBe('2026-03-05T00:00:00Z')
    expect(d1.lastEmailError).toBe('bounced: bad address')
    expect(m.has(null as never)).toBe(false)
  })
  it('clears the error when the most-recent email succeeded', () => {
    const m = aggregateIncidentMeta([
      { detachment_id: 'd2', incident_date: '2026-01-01T00:00:00Z', last_emailed_at: '2026-01-02T00:00:00Z', last_email_error: 'old failure' },
      { detachment_id: 'd2', incident_date: '2026-01-03T00:00:00Z', last_emailed_at: '2026-01-09T00:00:00Z', last_email_error: null },
    ])
    expect(m.get('d2')!.lastEmailError).toBeNull()
  })
})

describe('client_email_recipients inheritance re-baseline', () => {
  const base: RemediationRow = {
    id: 'd1', name: 'Site', status: 'operational', client_id: 'c1',
    contact_number: 'x', email: 'e@x.com', primary_contact: 'p', start_date: '2025-01-01',
    end_date: null, address_1: 'addr', latitude: 1, longitude: 2,
    hasIdof: true, incidentCount: 0,
    client_email_recipients: [],
    client_default_recipients: null,
  }
  it('is missing when both site and client are empty', () => {
    const f = REMEDIATION_FIELDS.find((x) => x.key === 'client_email_recipients')!
    expect(f.isMissing({ ...base })).toBe(true)
  })
  it('is NOT missing when the site inherits a non-empty client default', () => {
    const f = REMEDIATION_FIELDS.find((x) => x.key === 'client_email_recipients')!
    expect(f.isMissing({ ...base, client_default_recipients: ['c@y.com'] })).toBe(false)
  })
  it('is NOT missing when the site has its own recipients', () => {
    const f = REMEDIATION_FIELDS.find((x) => x.key === 'client_email_recipients')!
    expect(f.isMissing({ ...base, client_email_recipients: ['a@x.com'] })).toBe(false)
  })
  it('completeness counts an inheriting site as complete', () => {
    expect(completenessScore({ ...base, client_default_recipients: ['c@y.com'] })).toBe(1)
  })
})
