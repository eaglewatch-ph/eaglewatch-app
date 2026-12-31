import { describe, it, expect, vi, beforeEach } from 'vitest'

// The Manpower page. "Add branch" opens the Add Detachment form, which the CLIENTS section guards, not master-lists;
// and the IDOF ledger read, which decides the required-guard counts, used to throw past the page's own error panel.
const MCDO = '11111111-1111-4111-8111-111111111111'
const access = vi.hoisted(() => ({ edit: [] as string[] }))
const db = vi.hoisted(() => ({ lost: '' }))

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn().mockResolvedValue({}),
  canEditSection: (_a: unknown, key: string) => access.edit.includes(key),
  canViewSection: () => true,
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-01-15' }))
vi.mock('@/lib/manpower/guard-phones', () => ({
  loadManpowerPhones: async () => ({ failed: false, slotPhones: new Map(), tempOutPhones: new Map() }),
  withSlotPhones: (rows: unknown[]) => rows,
  withTempOutPhones: (rows: unknown[]) => rows,
}))
vi.mock('../../_shared/guard-options-loader', () => ({
  loadGuardOptions: async () => ({ options: [], pickerPhonesFailed: false, rosterFailed: false }),
}))
vi.mock('@/lib/store-groups/snapshot', () => {
  const empty = () => ({ branches: [], names: [] })
  return { loadStoreGroups: async () => empty(), emptySnapshot: empty }
})
vi.mock('@/lib/store-groups/server', () => ({ resolveCanEditGroups: async () => false }))
vi.mock('@/lib/store-groups/grouping', () => ({
  groupForManpower: () => [],
  summarizeGroups: () => ({ groups: 0, unnamed: 0, hiddenGroups: 0, vacantRelievers: 0, chips: [] }),
  groupAnchorOwners: () => new Map(),
  groupAnchorId: () => undefined,
}))
vi.mock('../../_shared/GuardSlotCell', () => ({ default: () => null }))
vi.mock('../../_shared/UndoRedoProvider', () => ({ UndoRedoProvider: () => null, UndoRedoToolbar: () => null }))
vi.mock('../BranchPicker', () => ({ default: () => null }))
vi.mock('../DutyCells', () => ({ DutyDsCell: () => null, DutyNsCell: () => null, DutyHoursDisplay: () => null }))
vi.mock('../TempOutSection', () => ({ default: () => null }))
vi.mock('../UnlinkedSlotsSection', () => ({ default: () => null }))
vi.mock('../_HistoryButton', () => ({ default: () => null }))
vi.mock('@/components/store-groups/GroupHeaderLabel', () => ({ default: () => null }))
vi.mock('@/components/store-groups/GroupsStrip', () => ({ default: () => null, GroupsUnavailableNotice: () => null }))
vi.mock('@/components/store-groups/MoveToGroupButton', () => ({ default: () => null }))
vi.mock('@/components/store-groups/GroupHistoryButton', () => ({ default: () => null }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const data = table === 'detachments' ? [{ id: 'd1', name: 'Demo Branch', status: 'operational' }] : []
      const result = db.lost === table ? { data: null, error: { message: 'lost', code: '57014' } } : { data, error: null }
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'order', 'eq', 'is', 'in', 'range']) c[m] = () => c
      c.single = async () => ({ data: { id: MCDO }, error: null })
      c.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(result).then(res, rej)
      return c
    },
  }),
}))

import Link from 'next/link'
import McDonaldsPage from '../page'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'

function findElement(node: unknown, type: unknown): { props: Record<string, unknown> } | null {
  if (!node || typeof node !== 'object') return null
  const el = node as { type?: unknown; props?: Record<string, unknown> }
  if (el.type === type) return el as { props: Record<string, unknown> }
  for (const v of Object.values(el.props ?? {})) {
    for (const k of Array.isArray(v) ? v : [v]) { const f = findElement(k, type); if (f) return f }
  }
  return null
}

const render = () => McDonaldsPage({ searchParams: Promise.resolve({}) })
const addBranchLink = async () => findElement(findElement(await render(), PageHeading)!.props.action, Link)

beforeEach(() => {
  access.edit = []
  db.lost = ''
})

describe('Manpower page', () => {
  it('an admin who can edit master lists but not clients gets no Add branch link', async () => {
    access.edit = ['master-lists']
    expect(await addBranchLink()).toBeNull()
  })

  it('an admin who can also edit clients gets the Add Detachment form with McDonald\'s preselected', async () => {
    access.edit = ['master-lists', 'clients']
    expect((await addBranchLink())!.props.href).toBe(`/dashboard/admin/clients/detachments/new?client_id=${MCDO}`)
  })

  it('a lost IDOF read shows the alert, not a crash or wrong required counts', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    db.lost = 'idof_entries'
    const page = await render()
    expect(findElement(page, LoadFailedAlert)!.props.error).toContain('authorized headcount (IDOF)')
    expect(findElement(page, 'table')).toBeNull()
  })
})
