import { describe, it, expect } from 'vitest'
import { buildFilerOptions } from './filer-options'

type Dev = { filedById: string | null; filedByName: string | null }
type Rbtd = { submittedById: string | null; submittedByName: string | null }

const dev = (filedById: string | null, filedByName: string | null): Dev => ({ filedById, filedByName })
const rbtd = (submittedById: string | null, submittedByName: string | null): Rbtd => ({ submittedById, submittedByName })

describe('buildFilerOptions', () => {
  it('always leads with an "All filers" clear option', () => {
    const opts = buildFilerOptions([], [])
    expect(opts).toEqual([{ value: '', label: 'All filers' }])
  })

  it('skips rows with no filer id', () => {
    const opts = buildFilerOptions([dev(null, 'Ghost')], [rbtd(null, null)])
    expect(opts).toEqual([{ value: '', label: 'All filers' }])
  })

  it('tallies a case count per filer', () => {
    const opts = buildFilerOptions(
      [dev('u1', 'Reyes'), dev('u1', 'Reyes'), dev('u2', 'Cruz')],
      [],
    )
    const reyes = opts.find((o) => o.value === 'u1')
    const cruz = opts.find((o) => o.value === 'u2')
    expect(reyes).toEqual({ value: 'u1', label: 'Reyes', count: 2 })
    expect(cruz).toEqual({ value: 'u2', label: 'Cruz', count: 1 })
  })

  it('dedups the same filer across the deviation and RBTD tabs into one combined count', () => {
    const opts = buildFilerOptions([dev('u1', 'Reyes')], [rbtd('u1', 'Reyes')])
    const reyes = opts.filter((o) => o.value === 'u1')
    expect(reyes).toHaveLength(1)
    expect(reyes[0].count).toBe(2)
  })

  it('sorts filers alphabetically by name, after the clear option', () => {
    const opts = buildFilerOptions([dev('u2', 'Zelvano'), dev('u1', 'Abrenko')], [])
    expect(opts.map((o) => o.label)).toEqual(['All filers', 'Abrenko', 'Zelvano'])
  })

  it('falls back to a dash label when a filer id has no resolved name, then upgrades to a later resolved name', () => {
    const opts = buildFilerOptions([dev('u1', null), dev('u1', 'Reyes')], [])
    const reyes = opts.find((o) => o.value === 'u1')
    expect(reyes).toEqual({ value: 'u1', label: 'Reyes', count: 2 })
  })
})
