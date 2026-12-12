import { describe, it, expect } from 'vitest'
import { correctionsHref, CORRECTIONS_PAGE_PATH } from '@/lib/sa-payroll/corrections/links'

describe('correctionsHref (ruling T9-URL)', () => {
  it('no params -> the base path only', () => {
    expect(correctionsHref()).toBe('/dashboard/reports/admin/sa-payroll/corrections')
    expect(correctionsHref({})).toBe(CORRECTIONS_PAGE_PATH)
    expect(correctionsHref({ sa: null, soundoff: undefined, correction: '' })).toBe(CORRECTIONS_PAGE_PATH)
  })
  it('uses the contract param names', () => {
    expect(correctionsHref({ correction: 'c1' })).toBe(`${CORRECTIONS_PAGE_PATH}?correction=c1`)
    expect(correctionsHref({ sa: 's1', soundoff: 'o1', correction: 'c1' })).toBe(`${CORRECTIONS_PAGE_PATH}?sa=s1&soundoff=o1&correction=c1`)
  })
  it('encodes values (URLSearchParams)', () => {
    expect(correctionsHref({ sa: 'a b&c=d' })).toBe(`${CORRECTIONS_PAGE_PATH}?sa=a+b%26c%3Dd`)
  })
})
