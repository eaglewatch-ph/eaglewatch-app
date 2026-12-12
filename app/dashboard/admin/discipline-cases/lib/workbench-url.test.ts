import { describe, it, expect } from 'vitest'
import { buildWorkbenchSearch, type WorkbenchFilters } from './workbench-url'

const NONE: WorkbenchFilters = { tab: 'deviation', q: '', status: '', source: '', det: '', sup: '', sort: '' }

// Order-independent param read.
const get = (search: string, key: string) => new URLSearchParams(search).get(key)

describe('buildWorkbenchSearch', () => {
  it('emits an empty string when every filter is at its default', () => {
    expect(buildWorkbenchSearch('', NONE)).toBe('')
  })

  it('drops the default deviation tab but persists the non-default rbtd tab', () => {
    expect(get(buildWorkbenchSearch('', { ...NONE, tab: 'deviation' }), 'tab')).toBeNull()
    expect(get(buildWorkbenchSearch('', { ...NONE, tab: 'rbtd' }), 'tab')).toBe('rbtd')
  })

  it('writes status / source / det / sup when set', () => {
    const out = buildWorkbenchSearch('', { ...NONE, status: 'open', source: 'biometric', det: 'd1', sup: 'u1' })
    expect(get(out, 'status')).toBe('open')
    expect(get(out, 'source')).toBe('biometric')
    expect(get(out, 'det')).toBe('d1')
    expect(get(out, 'sup')).toBe('u1')
  })

  it('trims the search term and omits a whitespace-only query', () => {
    expect(get(buildWorkbenchSearch('', { ...NONE, q: '  garcia ' }), 'q')).toBe('garcia')
    expect(get(buildWorkbenchSearch('', { ...NONE, q: '   ' }), 'q')).toBeNull()
  })

  it('preserves params the workbench does not own (months, case)', () => {
    const out = buildWorkbenchSearch('months=6&case=abc', { ...NONE, sup: 'u1' })
    expect(get(out, 'months')).toBe('6')
    expect(get(out, 'case')).toBe('abc')
    expect(get(out, 'sup')).toBe('u1')
  })

  it('writes the sort key when set and clears it when reset', () => {
    expect(get(buildWorkbenchSearch('', { ...NONE, sort: 'stalled:desc' }), 'sort')).toBe('stalled:desc')
    // Already-present sort is dropped when the filter resets to ''.
    expect(get(buildWorkbenchSearch('sort=stalled:desc', NONE), 'sort')).toBeNull()
  })

  it('clears an owned key when its filter is reset back to the default', () => {
    // Start from a URL that already carries a sup filter, then clear it.
    const out = buildWorkbenchSearch('months=12&sup=u1&det=d1', { ...NONE, det: 'd1' })
    expect(get(out, 'sup')).toBeNull()
    expect(get(out, 'det')).toBe('d1')
    expect(get(out, 'months')).toBe('12')
  })
})
