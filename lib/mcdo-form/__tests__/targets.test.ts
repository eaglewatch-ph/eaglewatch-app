import { afterEach, describe, expect, it, vi } from 'vitest'
import { formIdFromUrl, mcdoTargetConfig, validateTestFormUrl } from '../targets'

const BASE = 'https://forms.office.com/Pages/ResponsePage.aspx'
const urlFor = (id: string, host = 'forms.office.com') => `https://${host}/Pages/ResponsePage.aspx?id=${id}&origin=QRCode`

afterEach(() => vi.unstubAllEnvs())

describe('formIdFromUrl', () => {
  it('reads the id query parameter', () => {
    expect(formIdFromUrl(urlFor('SYN-ID-1'))).toBe('SYN-ID-1')
  })
  it('returns null for a missing id, a bad URL, or an empty id', () => {
    expect(formIdFromUrl(BASE)).toBeNull()
    expect(formIdFromUrl('not a url')).toBeNull()
    expect(formIdFromUrl(`${BASE}?id=`)).toBeNull()
  })
})

describe('validateTestFormUrl', () => {
  it('accepts an https Forms URL on each allowed host and returns a test cfg', () => {
    for (const host of ['forms.office.com', 'forms.cloud.microsoft', 'forms.microsoft.com']) {
      const r = validateTestFormUrl(urlFor('SYN-TEST-1', host), 'SYN-MCDO-1')
      expect(r).toEqual({ ok: true, cfg: { target: 'test', formId: 'SYN-TEST-1', formUrl: urlFor('SYN-TEST-1', host) } })
    }
  })
  it('accepts when McDo id is unknown (null)', () => {
    expect(validateTestFormUrl(urlFor('SYN-TEST-1'), null).ok).toBe(true)
  })
  it('rejects http', () => {
    expect(validateTestFormUrl(urlFor('SYN-TEST-1').replace('https:', 'http:'), null)).toEqual({ ok: false, error: 'not_https' })
  })
  it('rejects a foreign host, including look-alikes', () => {
    expect(validateTestFormUrl(urlFor('SYN-TEST-1', 'evil.example.com'), null)).toEqual({ ok: false, error: 'host_not_allowed' })
    expect(validateTestFormUrl(urlFor('SYN-TEST-1', 'forms.office.com.evil.example'), null)).toEqual({ ok: false, error: 'host_not_allowed' })
  })
  it('rejects a missing id and an unparseable URL', () => {
    expect(validateTestFormUrl(BASE, null)).toEqual({ ok: false, error: 'missing_id' })
    expect(validateTestFormUrl('nope', null)).toEqual({ ok: false, error: 'invalid_url' })
  })
  it('rejects the McDo form id (also differently cased)', () => {
    expect(validateTestFormUrl(urlFor('SYN-MCDO-1'), 'SYN-MCDO-1')).toEqual({ ok: false, error: 'same_as_mcdo' })
    expect(validateTestFormUrl(urlFor('syn-mcdo-1'), 'SYN-MCDO-1')).toEqual({ ok: false, error: 'same_as_mcdo' })
  })
})

describe('mcdoTargetConfig', () => {
  it('is null off Production even with the URL set', () => {
    vi.stubEnv('MCDO_FORM_URL', urlFor('SYN-MCDO-1'))
    for (const env of ['preview', 'development', '']) {
      vi.stubEnv('VERCEL_ENV', env)
      expect(mcdoTargetConfig()).toBeNull()
    }
  })
  it('is null in Production when the URL is missing or invalid', () => {
    vi.stubEnv('VERCEL_ENV', 'production')
    vi.stubEnv('MCDO_FORM_URL', '')
    expect(mcdoTargetConfig()).toBeNull()
    vi.stubEnv('MCDO_FORM_URL', urlFor('SYN-MCDO-1', 'evil.example.com'))
    expect(mcdoTargetConfig()).toBeNull()
    vi.stubEnv('MCDO_FORM_URL', BASE)
    expect(mcdoTargetConfig()).toBeNull()
  })
  it('returns the mcdo cfg in Production', () => {
    vi.stubEnv('VERCEL_ENV', 'production')
    vi.stubEnv('MCDO_FORM_URL', urlFor('SYN-MCDO-1'))
    expect(mcdoTargetConfig()).toEqual({ target: 'mcdo', formId: 'SYN-MCDO-1', formUrl: urlFor('SYN-MCDO-1') })
  })
})
