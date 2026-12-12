import { describe, it, expect } from 'vitest'
import { buildSaNameMap, buildSaRefsMap } from '../sa-name'

describe('buildSaNameMap', () => {
  it('uses supervisor employee names, comma-joined + sorted + deduped', () => {
    const map = buildSaNameMap(
      [
        { detachment_id: 'd1', full_name: 'Zaldy Cruz' },
        { detachment_id: 'd1', full_name: 'Ana Reyes' },
        { detachment_id: 'd1', full_name: 'Ana Reyes' }, // dup
      ],
      new Map([['d1', 'Stale Raw Name']]),
    )
    expect(map.get('d1')).toBe('Ana Reyes, Zaldy Cruz')
  })

  it('falls back to sa_name_raw when no supervisor row exists', () => {
    const map = buildSaNameMap([], new Map([['d2', 'Legacy SA']]))
    expect(map.get('d2')).toBe('Legacy SA')
  })

  it('returns null when neither a supervisor nor a non-empty raw name exists', () => {
    const map = buildSaNameMap(
      [{ detachment_id: 'd3', full_name: '  ' }], // blank name ignored
      new Map([['d3', '  ']]),                    // blank raw ignored
    )
    expect(map.get('d3')).toBeNull()
  })

  it('ignores blank/null supervisor names but still keeps real ones', () => {
    const map = buildSaNameMap(
      [
        { detachment_id: 'd4', full_name: null },
        { detachment_id: 'd4', full_name: 'Real SA' },
      ],
      new Map(),
    )
    expect(map.get('d4')).toBe('Real SA')
  })
})

describe('buildSaRefsMap', () => {
  it('pairs each supervisor name with its employee_id, sorted + deduped by name', () => {
    const map = buildSaRefsMap(
      [
        { detachment_id: 'd1', employee_id: 'e-zaldy', full_name: 'Zaldy Cruz' },
        { detachment_id: 'd1', employee_id: 'e-ana', full_name: 'Ana Reyes' },
        { detachment_id: 'd1', employee_id: 'e-ana-dup', full_name: 'Ana Reyes' }, // dup name, later id ignored
      ],
      new Map([['d1', 'Stale Raw Name']]),
    )
    expect(map.get('d1')).toEqual([
      { name: 'Ana Reyes', employeeId: 'e-ana' },
      { name: 'Zaldy Cruz', employeeId: 'e-zaldy' },
    ])
  })

  it('falls back to sa_name_raw with employeeId: null (no supervisor row to attach an id to)', () => {
    const map = buildSaRefsMap([], new Map([['d2', 'Legacy SA']]))
    expect(map.get('d2')).toEqual([{ name: 'Legacy SA', employeeId: null }])
  })

  it('returns [] when neither a supervisor nor a non-empty raw name exists', () => {
    const map = buildSaRefsMap(
      [{ detachment_id: 'd3', employee_id: 'e3', full_name: '  ' }], // blank name ignored
      new Map([['d3', '  ']]),                                       // blank raw ignored
    )
    expect(map.get('d3')).toEqual([])
  })

  it('a supervisor row with a null employee_id still yields the name, with employeeId null', () => {
    const map = buildSaRefsMap(
      [{ detachment_id: 'd5', employee_id: null, full_name: 'Orphan Row SA' }],
      new Map(),
    )
    expect(map.get('d5')).toEqual([{ name: 'Orphan Row SA', employeeId: null }])
  })
})
