import { describe, it, expect } from 'vitest'
import { buildServerTabHref } from '@/lib/employee-profile/server-tab-href'

const path = '/dashboard/admin/human-resources/employees/abc'

function parse(href: string): { pathname: string; params: URLSearchParams } {
  const i = href.indexOf('?')
  const pathname = i < 0 ? href : href.slice(0, i)
  const qs = i < 0 ? '' : href.slice(i + 1)
  return { pathname, params: new URLSearchParams(qs) }
}

describe('buildServerTabHref', () => {
  it('sets tab and preserves the pathname', () => {
    const href = buildServerTabHref(path, new URLSearchParams(), 'discipline-information')
    const { pathname, params } = parse(href)
    expect(pathname).toBe(path)
    expect(params.get('tab')).toBe('discipline-information')
  })

  it('drops every server-tab-specific param when target is not its owner', () => {
    const current = new URLSearchParams({
      tab: 'movement-history',
      mh_year: '2024',
      dh_year: '2023',
      periodStart: '2024-01-01',
      periodEnd: '2024-01-31',
      around: '2024-02-15',
      issue: '1',
    })
    const href = buildServerTabHref(path, current, 'deviations')
    const { params } = parse(href)
    expect(params.get('tab')).toBe('deviations')
    // Only periodStart/periodEnd should survive (they belong to Deviations).
    expect(params.get('periodStart')).toBe('2024-01-01')
    expect(params.get('periodEnd')).toBe('2024-01-31')
    expect(params.get('mh_year')).toBeNull()
    expect(params.get('dh_year')).toBeNull()
    expect(params.get('around')).toBeNull()
    expect(params.get('issue')).toBeNull()
  })

  it('keeps target-owned params when switching INTO their tab', () => {
    const current = new URLSearchParams({ around: '2024-03-15' })
    const href = buildServerTabHref(path, current, 'duty-pattern')
    const { params } = parse(href)
    expect(params.get('tab')).toBe('duty-pattern')
    expect(params.get('around')).toBe('2024-03-15')
  })

  it('preserves arbitrary unrelated params (carry-by-default)', () => {
    const current = new URLSearchParams({ q: 'jaro', view: 'compact' })
    const href = buildServerTabHref(path, current, 'discipline-information')
    const { params } = parse(href)
    expect(params.get('q')).toBe('jaro')
    expect(params.get('view')).toBe('compact')
  })

  it('extraSet adds keys that survive on top of carry rules', () => {
    const current = new URLSearchParams({ mh_year: '2024' }) // stale param
    const href = buildServerTabHref(path, current, 'discipline-information', { issue: '1' })
    const { params } = parse(href)
    expect(params.get('issue')).toBe('1')
    // mh_year is stripped because target is discipline-information.
    expect(params.get('mh_year')).toBeNull()
  })

  it('extraSet overrides an existing param of the same name', () => {
    const current = new URLSearchParams({ issue: '7' })
    const href = buildServerTabHref(path, current, 'discipline-information', { issue: '1' })
    const { params } = parse(href)
    expect(params.get('issue')).toBe('1')
  })

  it('does NOT clobber: starting from a non-empty URL, target-owned + extras survive', () => {
    const current = new URLSearchParams({
      tab: 'duty-pattern',
      around: '2024-02-15',
      filter: 'recent',
    })
    const href = buildServerTabHref(path, current, 'discipline-information', { issue: '1' })
    const { params } = parse(href)
    expect(params.get('tab')).toBe('discipline-information')
    expect(params.get('issue')).toBe('1')
    expect(params.get('around')).toBeNull() // stale
    expect(params.get('filter')).toBe('recent') // arbitrary param preserved
  })
})
