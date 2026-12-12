import { describe, it, expect } from 'vitest'
import { buildSiteHistoryRows, type SiteHistoryDirectory, type SiteHistoryRaw } from '../site-history/labels'

// Catches: a roster-import or store-merge move shown as "Moved in the app by ...", a deleted store shown blank or as a raw id, and a name the
// caller cannot read shown as an empty "by".
const row = (over: Partial<SiteHistoryRaw>): SiteHistoryRaw => ({
  id: 1, old_detachment_id: 'a', new_detachment_id: 'b', changed_at: '2026-12-08T01:00:00Z', changed_by: null, import_run_id: null, merge_id: null, ...over,
})
const dir = (over: Partial<SiteHistoryDirectory> = {}): SiteHistoryDirectory => ({
  stores: new Map([['a', 'Store A'], ['b', 'Store B']]),
  merges: [],
  people: new Map([['u1', 'Ana Admin']]),
  ...over,
})

describe('buildSiteHistoryRows', () => {
  it('labels an in-app move with the person, and a person the caller cannot read as "an app user"', () => {
    const [a, b] = buildSiteHistoryRows([row({ changed_by: 'u1' }), row({ id: 2, changed_by: 'u-unreadable' })], dir())
    expect(a).toMatchObject({ from: 'Store A', to: 'Store B', how: 'Moved in the app by Ana Admin' })
    expect(b.how).toBe('Moved in the app by an app user')
  })

  it('labels a roster import and a store merge by their markers, even when an actor is recorded', () => {
    const [imp, mrg] = buildSiteHistoryRows([row({ import_run_id: 7, changed_by: 'u1' }), row({ id: 2, merge_id: 'm1', changed_by: 'u1' })], dir())
    expect(imp.how).toBe('Roster import')
    expect(mrg.how).toBe('Store merge')
  })

  it('names a store a merge deleted from the merge record when readable, else "a merged store"; an unreferenced missing store is "a removed store"', () => {
    const merged = row({ old_detachment_id: 'gone', merge_id: 'm1' })
    const [seen] = buildSiteHistoryRows([merged], dir({ merges: [{ id: 'm1', src_id: 'gone', src_name: 'Old Store' }] }))
    expect(seen.from).toBe('Old Store')
    const [hidden] = buildSiteHistoryRows([merged], dir())
    expect(hidden.from).toBe('a merged store')
    const [removed] = buildSiteHistoryRows([row({ old_detachment_id: 'gone' })], dir())
    expect(removed.from).toBe('a removed store')
    // A -> B, then B merged into C: for a caller who cannot read the merge record, B reads the same on both rows.
    const [moved, mergedAway] = buildSiteHistoryRows(
      [row({ id: 1, old_detachment_id: 'a', new_detachment_id: 'b2' }), row({ id: 2, old_detachment_id: 'b2', new_detachment_id: 'b', merge_id: 'm2' })],
      dir(),
    )
    expect(moved.to).toBe('a merged store')
    expect(mergedAway.from).toBe('a merged store')
  })

  it('shows a guard without a site as "No store" and a system change (no actor, no marker) as such', () => {
    const [r] = buildSiteHistoryRows([row({ old_detachment_id: null })], dir())
    expect(r).toMatchObject({ from: 'No store', how: 'System change' })
  })
})
