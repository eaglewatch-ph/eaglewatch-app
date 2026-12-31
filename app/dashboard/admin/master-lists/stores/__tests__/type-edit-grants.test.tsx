import { describe, it, expect, vi, beforeEach } from 'vitest'

// The inline store-type actions run on the SERVICE key, so a page may hand its picker (canEditTypes) or its
// Recent changes / Undo button (canUndo) to a viewer only when the viewer can edit master-lists AND the account is active.
// Page-level truth table: the grant needs BOTH.
const canEditSection = vi.fn()
const db = vi.hoisted(() => ({ lost: '' }))
const isActive = vi.fn()

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn().mockResolvedValue({}), canEditSection: (...a: unknown[]) => canEditSection(...a) }))
vi.mock('@/lib/option-lists/active', () => ({ isActiveAccount: () => isActive() }))
vi.mock('@/lib/page-titles', () => ({ storeNameForTitle: vi.fn() }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: function BreadcrumbName() { return null } }))
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('notFound') } }))
vi.mock('../../store-types/load-store-type-options', () => ({
  loadStoreTypeOptions: async () => ({ options: [], degraded: false }),
}))
vi.mock('../StoreForm', () => ({ default: function StoreForm() { return null } }))
vi.mock('../actions', () => ({ createStore: vi.fn(), updateStore: vi.fn() }))
vi.mock('../../store-types/StoreTypesTable', () => ({ default: function StoreTypesTable() { return null } }))
vi.mock('../../store-types/StoreTypesRecentChanges', () => ({ default: function StoreTypesRecentChanges() { return null } }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'order', 'eq', 'range']) c[m] = () => c
      c.maybeSingle = async () => ({ data: { id: 's1', name: 'Store', store_types: { name: 'Mall' } }, error: null })
      c.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
        Promise.resolve(db.lost === table ? { data: null, error: { code: '57014' } } : { data: [], error: null }).then(res, rej)
      return c
    },
  }),
}))

import NewStorePage from '../new/page'
import EditStorePage from '../[id]/page'
import StoreTypesPage from '../../store-types/page'
import StoreForm from '../StoreForm'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import StoreTypesTable from '../../store-types/StoreTypesTable'
import StoreTypesRecentChanges from '../../store-types/StoreTypesRecentChanges'

// Depth-first search of the element tree a server component returned (props.children and element-valued props).
function findElement(node: unknown, type: unknown): { props: Record<string, unknown> } | null {
  if (!node || typeof node !== 'object') return null
  const el = node as { type?: unknown; props?: Record<string, unknown> }
  if (el.type === type) return el as { props: Record<string, unknown> }
  for (const v of Object.values(el.props ?? {})) {
    for (const k of Array.isArray(v) ? v : [v]) { const f = findElement(k, type); if (f) return f }
  }
  return null
}

const cases = [
  { canEdit: true, active: true, grant: true },
  { canEdit: true, active: false, grant: false },
  { canEdit: false, active: true, grant: false },
  { canEdit: false, active: false, grant: false },
]

beforeEach(() => {
  vi.clearAllMocks()
  db.lost = ''
})

describe.each(cases)('canEdit=$canEdit, active account=$active', ({ canEdit, active, grant }) => {
  beforeEach(() => {
    canEditSection.mockReturnValue(canEdit)
    isActive.mockResolvedValue(active)
  })

  it(`New Store page: canEditTypes is ${grant}`, async () => {
    const form = findElement(await NewStorePage(), StoreForm)!
    expect(form.props.canEditTypes).toBe(grant)
    expect(form.props.canEdit).toBe(canEdit)
  })

  it(`Edit Store page: canEditTypes is ${grant}`, async () => {
    const form = findElement(await EditStorePage({ params: Promise.resolve({ id: 's1' }) }), StoreForm)!
    expect(form.props.canEditTypes).toBe(grant)
    expect(form.props.canEdit).toBe(canEdit)
  })

  it(`Store Types page: Recent changes / Undo is ${grant ? 'offered' : 'withheld'}`, async () => {
    const heading = findElement(await StoreTypesPage(), PageHeading)!
    const offered = findElement(heading.props.secondary, StoreTypesRecentChanges) !== null
    expect(offered).toBe(grant)
  })
})

// The page dropped the read's error, so an outage showed "No store types yet." and invited adding them again.
it('Store Types page: a lost types read says it did not load, instead of an empty table', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  canEditSection.mockReturnValue(true)
  isActive.mockResolvedValue(true)
  db.lost = 'store_types'
  const page = await StoreTypesPage()
  expect(findElement(page, StoreTypesTable)).toBeNull()
  expect(findElement(page, LoadFailedAlert)!.props.what).toBe('the store types')
})
