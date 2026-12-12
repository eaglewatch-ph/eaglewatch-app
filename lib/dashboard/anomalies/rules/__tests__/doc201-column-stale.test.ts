import { describe, it, expect } from 'vitest'
import { buildStaleColumnItems } from '../doc201-column-stale'
import { computeDoc201Freshness } from '@/lib/doc201/freshness'

/** Newest-first, as getDoc201Freshness supplies. */
const fresh = (batches: { d: string; absent: string[] | null }[]) =>
  computeDoc201Freshness(batches.map((b) => ({ importDate: b.d, fileDate: b.d, absentColumns: b.absent })))

describe('buildStaleColumnItems', () => {
  it('is silent while the dropped column is still inside the threshold', () => {
    const f = fresh([
      { d: '2026-08-12', absent: ['medical_cert'] },
      { d: '2026-08-05', absent: [] },
    ])
    // APE last carried 08-05; on 08-20 that is 15 days — under 21.
    expect(buildStaleColumnItems(f, '2026-08-20')).toEqual([])
  })

  it('flags a column once its data has stood still past the threshold', () => {
    const f = fresh([
      { d: '2026-08-12', absent: ['medical_cert'] },
      { d: '2026-08-05', absent: [] },
    ])
    const items = buildStaleColumnItems(f, '2026-09-10')
    expect(items).toHaveLength(1)
    expect(items[0].id).toBe('medical_cert')
    expect(items[0].name).toBe('APE')
    expect(items[0].severity).toBe('danger')
    expect(items[0].subText).toBe(
      'Last carried by the Aug 5, 2026 import — 36 days ago · 1 export since then dropped it',
    )
  })

  it('pluralises the run of exports that dropped it', () => {
    const f = fresh([
      { d: '2026-08-12', absent: ['medical_cert'] },
      { d: '2026-08-08', absent: ['medical_cert'] },
      { d: '2026-08-05', absent: [] },
    ])
    expect(buildStaleColumnItems(f, '2026-09-10')[0].subText).toContain('2 exports since then dropped it')
  })

  it('never flags a column the newest import carried, however old the data', () => {
    // Whole-import staleness owns this case; flagging it here would report one
    // problem twice with two different remedies.
    const f = fresh([{ d: '2026-06-01', absent: [] }])
    expect(buildStaleColumnItems(f, '2026-09-10')).toEqual([])
  })

  it('never flags a column no import in the window ever carried', () => {
    // No date to name and no "restore it" ask that makes sense — reported via
    // neverCarriedColumns instead.
    const f = fresh([
      { d: '2026-08-12', absent: ['lesc'] },
      { d: '2026-08-05', absent: ['lesc'] },
    ])
    expect(buildStaleColumnItems(f, '2026-09-10')).toEqual([])
  })

  it('lists the worst-aged column first', () => {
    const f = fresh([
      { d: '2026-08-12', absent: ['medical_cert', 'chest_xray'] },
      { d: '2026-08-05', absent: ['medical_cert'] },
      { d: '2026-07-01', absent: [] },
    ])
    expect(buildStaleColumnItems(f, '2026-09-10').map((i) => i.name)).toEqual(['APE', 'Chest PA'])
  })

  it('reports nothing when there are no imports at all', () => {
    expect(buildStaleColumnItems(computeDoc201Freshness([]), '2026-09-10')).toEqual([])
  })
})
