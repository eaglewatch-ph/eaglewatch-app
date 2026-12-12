import type { ReactElement, ReactNode } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Admin tier: the admin-tier checks in these server pages are
// decided by isAdminRole, not by the 'admin' role that is injected at write time. Every
// department_manager-only / super_admin-only profile below carries NO 'admin' role and must keep
// the ability; a non-tier role must not get it. The real pages run; only the data layer and the
// heavy children are faked, and the child props are read back off the returned element tree.

let viewerRoles: string[] = []
let tableData: Record<string, unknown> = {}
// every chained call the pages made, and a per-table read error: the SP inspection pages must scope the store list to the client
let calls: { table: string; method: string; args: unknown[] }[] = []
let tableError: Record<string, unknown> = {}

vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => ({ id: 'u-viewer' })),
  findEmployeeIdForUser: vi.fn(async () => null),
  // the real rule: a profile's roles count only while it is active
  activeRoles: (p: { roles: string[]; status: string } | null | undefined) => (p?.status === 'active' ? p.roles : []),
}))
vi.mock('@/lib/admin-rbac/require', async (orig) => ({
  ...(await orig<object>()),
  requireSectionViewPage: vi.fn(async () => ({})),
}))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`) },
  notFound: () => { throw new Error('notFound') },
}))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => Date.parse('2026-10-06T00:00:00Z'),
  getRequestTodayPHT: () => '2026-10-06',
}))

function client() {
  return {
    from: (table: string) => {
      const data = table === 'profiles' ? { roles: viewerRoles, status: 'active' } : (tableData[table] ?? null)
      const result = { data, error: tableError[table] ?? null }
      const chain: any = new Proxy({}, {
        get: (_, prop) => {
          if (prop === 'then') return (res: (v: unknown) => unknown) => res(result)
          return (...args: unknown[]) => { calls.push({ table, method: String(prop), args }); return chain }
        },
      })
      return chain
    },
    rpc: async () => ({ data: null, error: null }),
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => client()) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => client()), hasAdminClient: () => true }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({
  BreadcrumbName: () => null,
  SetBreadcrumbs: () => null,
}))

// Children whose props carry the decision.
vi.mock('@/app/dashboard/reports/securityassistant/mcdonalds/inspection/[id]/InspectionDetail', () => ({
  default: function McdoInspectionDetail() { return null },
}))
vi.mock('@/app/dashboard/reports/securityassistant/planet-sports/inspection/[id]/InspectionDetail', () => ({
  default: function PsInspectionDetail() { return null },
}))
vi.mock('@/app/dashboard/reports/securityassistant/mcdonalds/inspection/new/SAInspectionSPForm', () => ({
  default: function McdoNewForm() { return null },
}))
vi.mock('@/app/dashboard/reports/securityassistant/planet-sports/inspection/new/SAInspectionSPForm', () => ({
  default: function PsNewForm() { return null },
}))
vi.mock('@/components/reports/inspection/HiddenStoresHint', () => ({ default: function HiddenStoresHint() { return null } }))
vi.mock('@/components/offline/ShellOwnerGate', () => ({ default: function ShellOwnerGate({ children }: { children: ReactNode }) { return children } }))
vi.mock('@/app/dashboard/reports/securityassistant/soundoff/new/lock-context', () => ({ resolveSaForLock: vi.fn(async () => null) }))
vi.mock('@/lib/sa-payroll/visit-lock', () => ({ visitLockForSa: vi.fn(async () => null) }))
vi.mock('@/app/dashboard/reports/guard/soundoff/[id]/edit/EditGuardSoundoffForm', () => ({
  default: function EditGuardSoundoffForm() { return null },
}))
vi.mock('@/app/dashboard/reports/securityassistant/inspection/other/actions', () => ({
  updateOtherActivity: vi.fn(),
}))

import McdoInspection from '../securityassistant/mcdonalds/inspection/[id]/page'
import PsInspection from '../securityassistant/planet-sports/inspection/[id]/page'
import McdoNewInspection from '../securityassistant/mcdonalds/inspection/new/page'
import PsNewInspection from '../securityassistant/planet-sports/inspection/new/page'
import { MSG_CLIENT_NOT_SET_UP } from '@/lib/sa-inspections/visit-fields'
import GuardSoundoffEdit from '../guard/soundoff/[id]/edit/page'
import OtherActivityEdit from '../securityassistant/inspection/other/[id]/edit/page'

function findByName(node: ReactNode, name: string): ReactElement | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const n of node) { const f = findByName(n, name); if (f) return f }
    return null
  }
  const el = node as ReactElement<{ children?: ReactNode }>
  if (typeof el.type === 'function' && (el.type as { name?: string }).name === name) return el
  return findByName(el.props?.children, name)
}

const idParams = { params: Promise.resolve({ id: 'rec-1' }) }

beforeEach(() => {
  viewerRoles = []
  tableData = {}
  calls = []
  tableError = {}
})

describe.each([
  ['McDonalds inspection detail', McdoInspection, 'McdoInspectionDetail', 'sa_inspections_sp'],
  ['Planet Sports inspection detail', PsInspection, 'PsInspectionDetail', 'sa_inspections_planet_sports_sp'],
] as const)('%s — canEdit / canDelete follow the admin tier', (_label, Page, childName, table) => {
  // Someone else's record, so only the admin tier (not the submitter rule) can grant edit.
  const record = { id: 'rec-1', submitted_by: 'u-other', sa_id: null, submitted_at: '2026-10-05T00:00:00Z', photo_url: null, detachments: null }

  async function propsFor(roles: string[]) {
    viewerRoles = roles
    // The page resolves its client row (R3-B3/R4-B2); the no-client-row arms are in the describe below.
    tableData = { [table]: record, clients: { id: 'client-1' } }
    const tree = (await Page(idParams)) as ReactElement
    const detail = findByName(tree, childName)
    expect(detail, 'inspection detail rendered').not.toBeNull()
    return detail!.props as { canEdit: boolean; canDelete: boolean }
  }

  it.each([['department_manager'], ['super_admin']])('%s-only (no admin role) can edit and delete', async (role) => {
    const p = await propsFor([role])
    expect(p.canEdit).toBe(true)
    expect(p.canDelete).toBe(true)
  })

  it('an SA who is not the submitter cannot edit or delete', async () => {
    const p = await propsFor(['sa', 'supervisor'])
    expect(p.canEdit).toBe(false)
    expect(p.canDelete).toBe(false)
  })
})

const eqFilters = (table: string) => calls.filter((c) => c.table === table && c.method === 'eq').map((c) => c.args)
const STORES = [{ id: 'd-1', name: 'Store 1', area: null, client_id: 'client-1' }]
const textOf = (node: ReactNode): string => {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf((node as ReactElement<{ children?: ReactNode }>).props?.children)
}

// Failure caught: the store pickers listing another client's stores (or EVERY client's, when the client row is missing), and a failed read
// shown as an empty list or the not-set-up message instead of the error boundary.
describe.each([
  ['McDonalds inspection detail', McdoInspection, 'McdoInspectionDetail', 'sa_inspections_sp', 'McDonalds'],
  ['Planet Sports inspection detail', PsInspection, 'PsInspectionDetail', 'sa_inspections_planet_sports_sp', 'Planet Sports'],
] as const)('%s — the store list is scoped to the form\'s client', (_label, Page, childName, table, clientName) => {
  const record = { id: 'rec-1', submitted_by: 'u-other', sa_id: null, submitted_at: '2026-10-05T00:00:00Z', photo_url: null, detachments: null }
  const setup = (over: Record<string, unknown> = {}) => { viewerRoles = ['super_admin']; tableData = { [table]: record, detachments: STORES, ...over } }

  it('with a client row the list query carries BOTH the client and single_post filters, and the detail gets that list', async () => {
    setup({ clients: { id: 'client-1' } })
    const detail = findByName((await Page(idParams)) as ReactElement, childName)
    expect(eqFilters('clients')).toContainEqual(['name', clientName])
    expect(eqFilters('detachments')).toEqual(expect.arrayContaining([['status', 'single_post'], ['client_id', 'client-1']]))
    expect((detail!.props as { detachments: unknown }).detachments).toEqual(STORES)
  })

  it('with NO client row the report still renders with an empty list and no store query is made', async () => {
    setup()
    const detail = findByName((await Page(idParams)) as ReactElement, childName)
    expect(detail, 'report rendered').not.toBeNull()
    expect((detail!.props as { detachments: unknown }).detachments).toEqual([])
    expect(calls.some((c) => c.table === 'detachments')).toBe(false)
  })

  it('a failed client read throws to the error boundary with constant text', async () => {
    setup({ clients: { id: 'client-1' } }); tableError = { clients: { message: 'secret db detail' } }
    await expect(Page(idParams)).rejects.toThrow('Could not load the inspection client.')
  })

  it('a failed store-list read throws instead of rendering an empty picker', async () => {
    setup({ clients: { id: 'client-1' } }); tableError = { detachments: { message: 'secret db detail' } }
    await expect(Page(idParams)).rejects.toThrow('Could not load the inspection stores.')
  })
})

describe.each([
  ['McDonalds new inspection', McdoNewInspection, 'McdoNewForm', 'McDonalds'],
  ['Planet Sports new inspection', PsNewInspection, 'PsNewForm', 'Planet Sports'],
] as const)('%s — the store list is scoped to the form\'s client', (_label, Page, formName, clientName) => {
  const setup = (over: Record<string, unknown> = {}) => { viewerRoles = ['super_admin']; tableData = { detachments: STORES, ...over } }

  it('with a client row the list query carries BOTH the client and single_post filters', async () => {
    setup({ clients: { id: 'client-1' } })
    const form = findByName((await Page()) as ReactElement, formName)
    expect(eqFilters('clients')).toContainEqual(['name', clientName])
    expect(eqFilters('detachments')).toEqual(expect.arrayContaining([['status', 'single_post'], ['client_id', 'client-1']]))
    expect((form!.props as { detachments: unknown }).detachments).toEqual(STORES)
  })

  it('with NO client row it shows the not-set-up message and never queries detachments (not the unfiltered list)', async () => {
    setup()
    const tree = (await Page()) as ReactElement
    expect(textOf(tree)).toContain(MSG_CLIENT_NOT_SET_UP)
    expect(findByName(tree, formName)).toBeNull()
    expect(calls.some((c) => c.table === 'detachments')).toBe(false)
  })

  it('a failed client read throws to the error boundary (never the not-set-up message)', async () => {
    setup({ clients: { id: 'client-1' } }); tableError = { clients: { message: 'secret db detail' } }
    await expect(Page()).rejects.toThrow('Could not load the inspection client.')
  })

  it('a failed store-list read throws instead of rendering an empty picker', async () => {
    setup({ clients: { id: 'client-1' } }); tableError = { detachments: { message: 'secret db detail' } }
    await expect(Page()).rejects.toThrow('Could not load the inspection stores.')
  })
})

describe('guard sound-off edit — canEditType follows the admin tier', () => {
  const record = {
    id: 'so-1', submitted_by: 'u-other', filed_on_behalf: false, guard_id: 'g-1', type: 'time_in', shift: 'day', hours_rendered: null,
    detachment_id: null, submitted_at: '2026-10-05T00:00:00Z', updated_at: null, employees: { full_name: 'G' },
  }

  async function formProps(roles: string[], submittedBy = 'u-other') {
    viewerRoles = roles
    tableData = { guard_soundoffs: { ...record, submitted_by: submittedBy } }
    const tree = (await GuardSoundoffEdit(idParams)) as ReactElement
    const form = findByName(tree, 'EditGuardSoundoffForm')
    expect(form, 'edit form rendered').not.toBeNull()
    return form!.props as { canEditType: boolean; readOnly: boolean }
  }

  it.each([['department_manager'], ['super_admin']])('%s-only (no admin role) can change the type and save', async (role) => {
    const p = await formProps([role])
    expect(p.canEditType).toBe(true)
    expect(p.readOnly).toBe(false)
  })

  it('a guard editing their own sound-off cannot change the type', async () => {
    const p = await formProps(['guard'], 'u-viewer')
    expect(p.canEditType).toBe(false)
    expect(p.readOnly).toBe(false)
  })

  it('a supervisor viewing someone else\'s sound-off gets the read-only form without type editing', async () => {
    const p = await formProps(['supervisor'])
    expect(p.canEditType).toBe(false)
    expect(p.readOnly).toBe(true)
  })
})

describe('other-activity edit page — admin-tier gate', () => {
  beforeEach(() => {
    tableData = { sa_other_activities: { id: 'rec-1', category: 'x', activity_date: '2026-10-05', detachments: null } }
  })

  it.each([['department_manager'], ['super_admin']])('%s-only (no admin role) opens the edit form', async (role) => {
    viewerRoles = [role]
    await expect(OtherActivityEdit(idParams)).resolves.toBeTruthy()
  })

  it.each([['sa'], ['supervisor'], ['guard']])('%s is sent back to /dashboard', async (role) => {
    viewerRoles = [role]
    await expect(OtherActivityEdit(idParams)).rejects.toThrow('redirect /dashboard')
  })
})
