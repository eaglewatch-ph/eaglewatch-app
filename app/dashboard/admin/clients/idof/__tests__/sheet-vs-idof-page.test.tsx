import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement } from 'react'

vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: vi.fn() }))
vi.mock('../hub-access', () => ({ redirectToVisibleTabIfDenied: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({})) }))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectAllInChunks: vi.fn(async () => []) }))
vi.mock('@/lib/master-sheet/links', () => ({ loadAllLinks: vi.fn(async () => []) }))
vi.mock('@/lib/master-sheet/snapshot', () => ({ loadRunRows: vi.fn() }))
vi.mock('@/lib/master-sheet/read', () => ({ IDOF_KINDS: ['headcount', 'sheet_arithmetic'], loadLastChecks: vi.fn(), loadOpenDifferences: vi.fn() }))
vi.mock('../(hub)/sheet-vs-idof/SheetVsIdofTable', () => ({ SheetVsIdofTable: () => null }))

import { loadRunRows } from '@/lib/master-sheet/snapshot'
import { loadAllLinks } from '@/lib/master-sheet/links'
import { loadLastChecks, loadOpenDifferences } from '@/lib/master-sheet/read'
import SheetVsIdofPage from '../(hub)/sheet-vs-idof/page'

const check = { id: 'check-1', started_at: '2026-11-27T22:00:00Z', check_outcome: 'ok' as const, published_at: '2026-11-27T22:01:00Z', error: null, error_kind: null }
const diff = (field: string) => ({ id: field, sheet_row_id: 'R1', detachment_id: null, kind: 'headcount' as const, field, sheet_value: '3', app_value: '2', contributors: null, first_seen_at: '2026-11-20T00:00:00Z', detachment_name: null })

async function tableProps() {
  const page = (await SheetVsIdofPage()) as ReactElement<{ children: ReactElement<{ groups: { name: string; cells: { field: string }[]; sites: { id: string }[]; sitesChanged: boolean }[] }>[] }>
  return page.props.children[1].props
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(loadLastChecks).mockResolvedValue({ latest: check, lastOk: check })
})

describe('Sheet vs IDOF page', () => {
  it('names a row from the check that published its differences, and lists its cells Monday first, day shift before night shift', async () => {
    vi.mocked(loadOpenDifferences).mockResolvedValue([diff('Thu NS'), diff('Mon DS'), diff('Sun DS'), diff('Mon NS')])
    vi.mocked(loadRunRows).mockResolvedValue([{ rowId: 'R1', name: 'Name at the check' }] as never)
    const { groups } = await tableProps()
    // a later import preview's read (a different run) is never the source of the label
    expect(loadRunRows).toHaveBeenCalledWith(expect.anything(), 'check-1')
    expect(groups[0].name).toBe('Name at the check')
    expect(groups[0].cells.map((c) => c.field)).toEqual(['Mon DS', 'Mon NS', 'Thu NS', 'Sun DS'])
  })

  // Failure caught: a pooled sub in the contributors made every pooled mismatch read "Sites changed since the last check" and hid its Add IDOF links.
  it('a pooled sub among the contributors is kept for the IDOF links but does not make the row look re-linked', async () => {
    vi.mocked(loadAllLinks).mockResolvedValueOnce([{ sheet_row_id: 'R1', detachment_id: 'main', skip_reason: null }])
    vi.mocked(loadOpenDifferences).mockResolvedValue([{ ...diff('Mon DS'), contributors: [{ detachment_id: 'main', value: 8, stand_in: false }, { detachment_id: 'sub', value: 8, stand_in: false, sub_of: 'main' }] }] as never)
    vi.mocked(loadRunRows).mockResolvedValue([{ rowId: 'R1', name: 'Pooled' }] as never)
    const { groups } = await tableProps()
    expect(groups[0].sites.map((s) => s.id)).toEqual(['main', 'sub'])
    expect(groups[0].sitesChanged).toBe(false)
  })

  // Failure caught: a pooled sub paired to its own row after the check still offered "Add IDOF entry" on the main's row, for a site now compared elsewhere.
  it('a pooled sub that has since been paired to its own sheet row marks the main row as changed', async () => {
    vi.mocked(loadAllLinks).mockResolvedValueOnce([{ sheet_row_id: 'R1', detachment_id: 'main', skip_reason: null }, { sheet_row_id: 'R2', detachment_id: 'sub', skip_reason: null }])
    vi.mocked(loadOpenDifferences).mockResolvedValue([{ ...diff('Mon DS'), contributors: [{ detachment_id: 'main', value: 8, stand_in: false }, { detachment_id: 'sub', value: 8, stand_in: false, sub_of: 'main' }] }] as never)
    vi.mocked(loadRunRows).mockResolvedValue([{ rowId: 'R1', name: 'Pooled' }] as never)
    const { groups } = await tableProps()
    expect(groups[0].sitesChanged).toBe(true)
  })

  // Without the re-read the page showed check-1's differences under check-2's row names and date.
  it('re-reads the differences when a check published between reading them and the check, so names and differences come from one check', async () => {
    const check2 = { ...check, id: 'check-2' }
    vi.mocked(loadLastChecks).mockReset()
    vi.mocked(loadLastChecks).mockResolvedValueOnce({ latest: check, lastOk: check }).mockResolvedValue({ latest: check2, lastOk: check2 })
    vi.mocked(loadOpenDifferences).mockResolvedValueOnce([diff('Mon DS')]).mockResolvedValue([diff('Tue DS')])
    vi.mocked(loadRunRows).mockResolvedValue([{ rowId: 'R1', name: 'Name at check 2' }] as never)
    const { groups } = await tableProps()
    expect(loadOpenDifferences).toHaveBeenCalledTimes(2)
    expect(loadRunRows).toHaveBeenCalledWith(expect.anything(), 'check-2')
    expect(groups[0].cells.map((c) => c.field)).toEqual(['Tue DS'])
  })
})
