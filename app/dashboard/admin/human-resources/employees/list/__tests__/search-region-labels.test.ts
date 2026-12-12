import { describe, it, expect } from 'vitest'
import { employeeRegionLabels } from '../search-region-labels'

describe('employeeRegionLabels', () => {
  it('returns nothing for an ordinary row', () => {
    expect(employeeRegionLabels({})).toEqual([])
  })
  it('labels the exact-code region', () => {
    expect(employeeRegionLabels({ searchExactLabel: true })).toEqual([{ kind: 'exact', text: 'Exact code match' }])
  })
  it('words the terminal divider with the whole-result count', () => {
    expect(employeeRegionLabels({ searchTerminalDivider: 42 })).toEqual([
      { kind: 'terminal', text: 'Resigned, dismissed, AWOL, back-out or deceased · 42' },
    ])
  })
})
