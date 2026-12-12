import { describe, it, expect } from 'vitest'
import { pickMistaggedStores, type MistagRow } from '../mistagged-single-post'

// Build a dominant client (>= 5 single_post, >= 80% of active) plus one
// operational store under it — the store the rule should flag.
function planetSports(overrides: Partial<MistagRow> & { id: string; status: string }): MistagRow {
  return { name: `PS ${overrides.id}`, client_id: 'PS', client_name: 'Planet Sports', ...overrides }
}

describe('pickMistaggedStores', () => {
  it('flags an operational store under a single-post-dominant client', () => {
    const rows: MistagRow[] = [
      ...Array.from({ length: 6 }, (_, i) => planetSports({ id: `sp${i}`, status: 'single_post' })),
      planetSports({ id: 'op1', status: 'operational', name: 'Abercrombie' }),
    ]
    const flagged = pickMistaggedStores(rows)
    expect(flagged.map((r) => r.id)).toEqual(['op1'])
  })

  it('does NOT flag an operational store under a mixed (non-dominant) client', () => {
    const rows: MistagRow[] = [
      { id: 'm1', name: 'Mega A', status: 'single_post', client_id: 'MEGA', client_name: 'Megaworld' },
      { id: 'm2', name: 'Mega B', status: 'single_post', client_id: 'MEGA', client_name: 'Megaworld' },
      // 5 operational → single_post is only 2/7 ≈ 29%, not dominant
      ...Array.from({ length: 5 }, (_, i) => ({ id: `mo${i}`, name: `Mega Op ${i}`, status: 'operational', client_id: 'MEGA', client_name: 'Megaworld' })),
    ]
    expect(pickMistaggedStores(rows)).toEqual([])
  })

  it('never flags a store that is already tagged single_post', () => {
    const rows: MistagRow[] = Array.from({ length: 6 }, (_, i) =>
      planetSports({ id: `sp${i}`, status: 'single_post' }),
    )
    expect(pickMistaggedStores(rows)).toEqual([])
  })

  it('ignores rows with no client', () => {
    const rows: MistagRow[] = [
      ...Array.from({ length: 6 }, (_, i) => planetSports({ id: `sp${i}`, status: 'single_post' })),
      { id: 'orphan', name: 'No client', status: 'operational', client_id: null, client_name: null },
    ]
    expect(pickMistaggedStores(rows)).toEqual([])
  })

  it('returns empty for empty input', () => {
    expect(pickMistaggedStores([])).toEqual([])
  })
})
