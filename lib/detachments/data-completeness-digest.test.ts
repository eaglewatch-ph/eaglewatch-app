import { describe, it, expect } from 'vitest'
import {
  dataCompletenessFingerprint,
  decideCompletenessDigest,
  buildCompletenessDigestMessage,
} from './data-completeness-digest'
import type { GapSite } from './data-completeness-digest'

function site(over: Partial<GapSite>): GapSite {
  return { detachmentId: 'd1', name: 'Alpha', missingCount: 2, ...over }
}

describe('dataCompletenessFingerprint', () => {
  it('is order-independent — same set in different order → same fingerprint', () => {
    const a = [site({ detachmentId: 'd1' }), site({ detachmentId: 'd2' })]
    const b = [site({ detachmentId: 'd2' }), site({ detachmentId: 'd1' })]
    expect(dataCompletenessFingerprint(a)).toBe(dataCompletenessFingerprint(b))
    expect(dataCompletenessFingerprint(a)).toBe('d1,d2')
  })

  it('is empty for an empty list', () => {
    expect(dataCompletenessFingerprint([])).toBe('')
  })

  it('deduplicates — duplicate detachmentId collapses to one entry', () => {
    const a = [site({ detachmentId: 'd1' }), site({ detachmentId: 'd1' })]
    expect(dataCompletenessFingerprint(a)).toBe('d1')
  })

  it('changes when a site is added (membership change)', () => {
    const before = [site({ detachmentId: 'd1' })]
    const after = [site({ detachmentId: 'd1' }), site({ detachmentId: 'd2' })]
    expect(dataCompletenessFingerprint(before)).not.toBe(dataCompletenessFingerprint(after))
  })

  it('changes when a site is removed (membership change)', () => {
    const before = [site({ detachmentId: 'd1' }), site({ detachmentId: 'd2' })]
    const after = [site({ detachmentId: 'd1' })]
    expect(dataCompletenessFingerprint(before)).not.toBe(dataCompletenessFingerprint(after))
  })
})

describe('decideCompletenessDigest', () => {
  const s = [site({ detachmentId: 'd1' })]

  it('fires when the set is non-empty and the fingerprint changed', () => {
    expect(decideCompletenessDigest(s, '')).toEqual({
      fire: true,
      fingerprint: 'd1',
      count: 1,
    })
  })

  it('does not fire when the fingerprint is unchanged (same set)', () => {
    expect(decideCompletenessDigest(s, 'd1')).toEqual({
      fire: false,
      fingerprint: 'd1',
      count: 1,
    })
  })

  it('does not fire when the list is empty (even if fingerprint differs)', () => {
    expect(decideCompletenessDigest([], 'd1')).toEqual({
      fire: false,
      fingerprint: '',
      count: 0,
    })
  })

  it('populates count and fingerprint correctly on multi-site input', () => {
    const many = [
      site({ detachmentId: 'd1' }),
      site({ detachmentId: 'd2' }),
      site({ detachmentId: 'd3' }),
    ]
    const result = decideCompletenessDigest(many, '')
    expect(result.count).toBe(3)
    expect(result.fingerprint).toBe('d1,d2,d3')
    expect(result.fire).toBe(true)
  })
})

describe('buildCompletenessDigestMessage', () => {
  it('uses the plural form for multiple sites', () => {
    const msg = buildCompletenessDigestMessage([
      site({ detachmentId: 'd1', name: 'Alpha', missingCount: 3 }),
      site({ detachmentId: 'd2', name: 'Bravo', missingCount: 1 }),
    ])
    expect(msg.title).toBe('2 sites with incomplete data')
    expect(msg.body).toContain('Alpha')
    expect(msg.body).toContain('Bravo')
  })

  it('uses the singular form for a single site', () => {
    const msg = buildCompletenessDigestMessage([site({ name: 'Alpha', missingCount: 2 })])
    expect(msg.title).toBe('1 site with incomplete data')
  })

  it('lists up to 5 sites; appends "+M more" when there are more than 5', () => {
    const many = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((n, i) =>
      site({ detachmentId: `d${i}`, name: n, missingCount: 1 }),
    )
    const msg = buildCompletenessDigestMessage(many)
    expect(msg.body).toContain('A')
    expect(msg.body).toContain('E')
    expect(msg.body).not.toContain('F')
    expect(msg.body).toContain('+2 more')
  })

  it('does not append "+M more" when there are exactly 5 sites', () => {
    const five = ['A', 'B', 'C', 'D', 'E'].map((n, i) =>
      site({ detachmentId: `d${i}`, name: n, missingCount: 1 }),
    )
    const msg = buildCompletenessDigestMessage(five)
    expect(msg.body).not.toContain('more')
  })

  it('includes the missing-field count for each listed site', () => {
    const msg = buildCompletenessDigestMessage([
      site({ detachmentId: 'd1', name: 'Alpha', missingCount: 4 }),
    ])
    expect(msg.body).toContain('4')
  })

  it('deduplicates by name — two entries with the same name appear only once in the list', () => {
    const msg = buildCompletenessDigestMessage([
      site({ detachmentId: 'd1', name: 'Alpha', missingCount: 3 }),
      site({ detachmentId: 'd2', name: 'Alpha', missingCount: 1 }), // duplicate name
      site({ detachmentId: 'd3', name: 'Bravo', missingCount: 2 }),
    ])
    // count stays at 3 (total sites), but Alpha should only appear once in the list
    expect(msg.title).toBe('3 sites with incomplete data')
    const listPart = msg.body.split(':')[1] ?? ''
    const alphaOccurrences = (listPart.match(/Alpha/g) ?? []).length
    expect(alphaOccurrences).toBe(1)
    expect(msg.body).toContain('Bravo')
  })
})

describe('companies without a Client ID (owner extra)', () => {
  const sites = [site({ detachmentId: 'd1', name: 'Alpha' })]
  const missing = { count: 3, sample: ['Acme', 'Beta Corp', 'Cobalt'] }
  const base = decideCompletenessDigest(sites, '')

  it('count 0 (or no argument) leaves the fingerprint exactly as before this feature', () => {
    expect(decideCompletenessDigest(sites, '', { count: 0, sample: [] }).fingerprint).toBe(base.fingerprint)
    expect(decideCompletenessDigest(sites, '', undefined)).toEqual(base)
    expect(base.fingerprint).toBe('d1')
  })

  it('count 0 does not fire by itself and adds nothing to the message', () => {
    expect(decideCompletenessDigest([], '', { count: 0, sample: [] }).fire).toBe(false)
    const msg = buildCompletenessDigestMessage(sites, { count: 0, sample: [] })
    expect(msg).toEqual(buildCompletenessDigestMessage(sites))
    expect(msg.body).not.toContain('Client ID')
  })

  it('a change in the count alone changes the fingerprint and fires', () => {
    const last = decideCompletenessDigest(sites, '', missing).fingerprint
    expect(last).not.toBe(base.fingerprint)
    expect(decideCompletenessDigest(sites, last, missing).fire).toBe(false)
    const changed = decideCompletenessDigest(sites, last, { count: 2, sample: ['Acme', 'Beta Corp'] })
    expect(changed.fingerprint).not.toBe(last)
    expect(changed.fire).toBe(true)
  })

  it('companies alone (no gap sites) are enough to fire', () => {
    const d = decideCompletenessDigest([], '', missing)
    expect(d.fire).toBe(true)
    expect(d.count).toBe(0)
    expect(d.missingClientIds).toBe(3)
  })

  it('an unknown count (null) keeps the previous count in the cursor, so an outage does not re-fire next week', () => {
    const last = decideCompletenessDigest(sites, '', missing).fingerprint
    const d = decideCompletenessDigest(sites, last, null)
    expect(d.fingerprint).toBe(last)
    expect(d.fire).toBe(false)
    expect(decideCompletenessDigest([], last, null).fire).toBe(false)
  })

  it('the message gets one plain line with the sample and the filtered Companies link', () => {
    const msg = buildCompletenessDigestMessage(sites, missing, 'https://app.example')
    expect(msg.title).toBe('1 site with incomplete data')
    expect(msg.body).toContain(
      'Companies without a Client ID: 3 (e.g. Acme, Beta Corp, Cobalt) https://app.example/dashboard/admin/clients/companies?missing=1',
    )
  })

  it('with no gap sites the title and body lead with the companies line', () => {
    const msg = buildCompletenessDigestMessage([], { count: 1, sample: ['Acme'] }, 'https://app.example')
    expect(msg.title).toBe('1 company without a Client ID')
    expect(msg.body).toBe(
      'Companies without a Client ID: 1 (e.g. Acme) https://app.example/dashboard/admin/clients/companies?missing=1',
    )
  })
  it('the email link is absolute by default (B1-2: a relative path is not clickable in an email)', () => {
    expect(buildCompletenessDigestMessage([], { count: 1, sample: ['Acme'] }).body).toMatch(/ https?:\/\/[^ ]+\/dashboard\/admin\/clients\/companies\?missing=1$/)
  })
})
