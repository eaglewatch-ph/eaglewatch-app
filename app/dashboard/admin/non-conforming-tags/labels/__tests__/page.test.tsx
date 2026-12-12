import { renderToStaticMarkup } from 'react-dom/server'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// R-T9-COUNTS: "Tags Using" comes from the nct_label_usage RPC counts, never from an unpaged non_conforming_tags read
// (PostgREST caps a read at 1,000 rows, so the old JS tally was wrong past 1,000 tags).
const tableReads: string[] = []
const labelRows = vi.fn()
const loadCounts = vi.fn()

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn().mockResolvedValue({}), canEditSection: () => true }))
vi.mock('@/lib/option-lists/active', () => ({ isActiveAccount: vi.fn().mockResolvedValue(true) }))
vi.mock('../../load-label-options', () => ({ loadNctTagCounts: () => loadCounts() }))
vi.mock('../LabelsTable', () => ({ default: function LabelsTable() { return null } }))
vi.mock('../LabelsRecentChanges', () => ({ default: function LabelsRecentChanges() { return null } }))
vi.mock('@/components/ui/load-failed-alert', () => ({ LoadFailedAlert: ({ what }: { what: string }) => <div role="alert">Couldn&apos;t load {what}</div> }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (t: string) => {
      tableReads.push(t)
      const c: any = { select: () => c, order: () => c, then: (res: any, rej: any) => Promise.resolve(labelRows(t)).then(res, rej) }
      return c
    },
  }),
}))

import LabelsAdminPage from '../page'
import LabelsTable from '../LabelsTable'

function findTable(node: any): any {
  if (!node || typeof node !== 'object') return null
  if (node.type === LabelsTable) return node
  const kids = node.props?.children
  for (const k of Array.isArray(kids) ? kids : [kids]) { const f = findTable(k); if (f) return f }
  return null
}

const LABELS = [
  { id: 'a', label: 'Alpha', sort_order: 1, active: true, system_key: null },
  { id: 'b', label: 'Beta', sort_order: 2, active: false, system_key: 'demand_incomplete' },
  { id: 'c', label: 'Gamma', sort_order: 3, active: true, system_key: null },
]
beforeEach(() => {
  vi.clearAllMocks()
  tableReads.length = 0
  labelRows.mockReturnValue({ data: LABELS, error: null })
  loadCounts.mockResolvedValue(new Map([['a', 1500], ['b', 2]]))   // 1,500 is past the old 1,000-row cap
})

describe('Labels page counts', () => {
  it('tag_count comes from the RPC counts (exact past 1,000), 0 for a label with none, inactive labels included', async () => {
    const rows = findTable(await LabelsAdminPage()).props.rows
    expect(rows.map((r: any) => [r.id, r.tag_count, r.locked, r.active])).toEqual([
      ['a', 1500, false, true], ['b', 2, true, false], ['c', 0, false, true],
    ])
  })

  it('never reads non_conforming_tags', async () => {
    await LabelsAdminPage()
    expect(tableReads).toEqual(['non_conforming_tag_labels'])
  })

  it('counts that could not be loaded render as unknown (null), not as 0', async () => {
    loadCounts.mockResolvedValue(null)
    const rows = findTable(await LabelsAdminPage()).props.rows
    expect(rows.map((r: any) => r.tag_count)).toEqual([null, null, null])
  })

  it('a failed labels read shows the load-failed alert and no table, not an empty "No labels yet."', async () => {
    // A failed read used to reach the table as zero rows: admins saw "No labels yet." and could re-create labels that exist.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    labelRows.mockReturnValue({ data: null, error: { message: 'boom' } })
    const page = await LabelsAdminPage()
    expect(findTable(page)).toBeNull()
    expect(renderToStaticMarkup(page)).toContain('role="alert"')
  })
})
