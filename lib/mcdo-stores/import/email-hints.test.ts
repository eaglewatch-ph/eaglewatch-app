import { describe, it, expect } from 'vitest'
import { emailDomainWarnings } from './email-hints'
import type { NormalizedStoreRow } from './types'

function row(extra: Partial<NormalizedStoreRow>): NormalizedStoreRow {
  return {
    store_code: '1', store_name: 'Test', region: null, pc: null,
    om_name: null, om_phone: null, om_email: null,
    oc_name: null, oc_phone: null, oc_email: null,
    rgm_name: null, rgm_contact: null, rgm_email: null, ...extra,
  }
}

describe('emailDomainWarnings', () => {
  it('passes a correct RGM domain with no warning', () => {
    expect(emailDomainWarnings([row({ rgm_email: 'jdoe+synthetic@mcd.com.ph' })])).toEqual([])
  })
  it('flags a wrong RGM domain', () => {
    const w = emailDomainWarnings([row({ rgm_email: 'jdoe@example.com' })])
    expect(w).toHaveLength(1)
    expect(w[0].reason).toContain('domain looks unexpected')
    expect(w[0].raw).toBe('jdoe@example.com')
  })
  it('flags a malformed email', () => {
    const w = emailDomainWarnings([row({ rgm_email: 'a@b, c' })])
    expect(w).toHaveLength(1)
    expect(w[0].reason).toContain('malformed')
  })
  it('ignores blank emails', () => {
    expect(emailDomainWarnings([row({ om_email: '', oc_email: null })])).toEqual([])
  })
  it('accepts the corporate domain for OM/OC', () => {
    expect(emailDomainWarnings([row({ om_email: 'om+synthetic@ph.mcd.com', oc_email: 'oc+synthetic@ph.mcd.com' })])).toEqual([])
  })
  it('flags a wrong OM domain', () => {
    const w = emailDomainWarnings([row({ om_email: 'mgr@example.com' })])
    expect(w).toHaveLength(1)
    expect(w[0].reason).toContain('domain looks unexpected')
  })
})
