// Authorization for the "Manhours ended" card: the card reads ONLY ctx.detachmentIds, and SaHomeView builds that scope from the
// SUBJECT (an ordinary SA's own record - ?as= is ignored; a head SA = own + head-client stores; an admin ?as= preview = the
// subject's stores). The card must never be a way to see another SA's stores.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

let viewerRoles: string[]
let headClientIds: string[]
const scopeCalls: string[] = []
const loadEndedStores = vi.fn()

const SCOPES: Record<string, string[]> = { 'emp-own': ['d-own'], 'emp-other': ['d-other'], 'emp-subject': ['d-subject'] }

vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`redirect ${to}`) } }))
vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => ({ id: 'u1' })),
  findEmployeeIdForUser: vi.fn(async () => 'emp-own'),
}))
vi.mock('@/lib/admin-rbac/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => null),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          single: async () => ({ data: { status: 'active', roles: viewerRoles } }),
          maybeSingle: async () => ({ data: table === 'employees' ? { full_name: 'Test SA' } : null }),
        }),
        in: async () => ({
          data: table === 'clients'
            ? [{ id: 'c-head', name: 'McDonalds' }]
            : [{ id: 'd-head-open', clients: { name: 'McDonalds' } }, { id: 'd-head-closed', clients: { name: 'McDonalds' } }],
          error: null,
        }),
      }),
    }),
  })),
}))
vi.mock('@/lib/dashboard/role-home/fetchers/sa/scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dashboard/role-home/fetchers/sa/scope')>()),
  getSaScopeForEmployee: vi.fn(async (_sb: unknown, employeeId: string) => {
    scopeCalls.push(employeeId)
    const ids = SCOPES[employeeId] ?? []
    return { detachmentIds: ids, storeIds: [], stores: [], detachmentClients: Object.fromEntries(ids.map((i) => [i, 'McDonalds'])), clients: ['McDonalds'] }
  }),
  loadDetachmentStatuses: vi.fn(async () => ({ 'd-head-closed': 'terminated' })),
}))
vi.mock('@/lib/dashboard/role-home/fetchers/sa/soundoff-state', () => ({
  getSaTodaySoundoffState: vi.fn(async () => ({ state: 'off' })),
  saDutyPill: vi.fn(() => ({ label: 'Off Duty', tone: 'warn' })),
}))
vi.mock('@/lib/sa-scope/head', () => ({
  getHeadClientIds: vi.fn(async () => headClientIds),
  loadHeadDetachmentIds: vi.fn(async () => ['d-head-open', 'd-head-closed']),
  loadHeadStores: vi.fn(async () => []),
}))
vi.mock('@/components/dashboard/role-home/RoleHomeHeader', () => ({ RoleHomeHeader: () => null }))
vi.mock('@/components/dashboard/role-home/RoleHomeGrid', () => ({ RoleHomeGrid: () => null }))
vi.mock('@/components/dashboard/role-home/SubjectHomePicker', () => ({ SubjectHomePicker: () => null }))
vi.mock('@/components/sa-home/SaClientTiles', () => ({ default: () => null }))
vi.mock('@/components/sa-home/HeadSaChip', () => ({ HeadSaChip: () => null }))
vi.mock('@/components/sa-home/SAHomeBottomBar', () => ({ default: () => null }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ admin: true }) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-11-10T04:00:00Z') }))
vi.mock('@/lib/detachments/auto-close-settings', () => ({ readAutoCloseEnabled: async () => ({ ok: true, enabled: true }) }))
vi.mock('@/lib/detachments/auto-close', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/detachments/auto-close')>()),
  loadEndedStores: (...a: unknown[]) => loadEndedStores(...a),
}))

import { SaHomeView } from '../SaHomeView'
import { RoleHomeGrid } from '@/components/dashboard/role-home/RoleHomeGrid'
import EndedManhoursCard from '../cards/EndedManhoursCard'

function findCtx(node: ReactNode): RoleHomeContext | null {
  if (Array.isArray(node)) { for (const n of node) { const r = findCtx(n); if (r) return r } return null }
  if (!isValidElement(node)) return null
  const el = node as ReactElement<{ ctx?: RoleHomeContext; children?: ReactNode }>
  return el.type === RoleHomeGrid ? (el.props.ctx ?? null) : findCtx(el.props.children)
}
const homeCtx = async (searchParams: { as?: string }) => {
  const ctx = findCtx(await SaHomeView({ searchParams: Promise.resolve(searchParams) }))
  if (!ctx) throw new Error('no ctx')
  return ctx
}

beforeEach(() => {
  scopeCalls.length = 0
  headClientIds = []
  viewerRoles = ['sa']
  loadEndedStores.mockReset().mockResolvedValue({ close: [], held: [] })
})

describe('"Manhours ended" card scope', () => {
  it("an ordinary SA with ?as=<another SA's employee id> gets their OWN scope; the card reads only that", async () => {
    const ctx = await homeCtx({ as: 'emp-other' })
    expect(scopeCalls).toEqual(['emp-own'])
    expect(ctx.employeeId).toBe('emp-own')
    expect(ctx.previewEmployeeId).toBeNull()
    expect(ctx.detachmentIds).toEqual(['d-own'])
    await EndedManhoursCard({ ctx })
    expect(loadEndedStores).toHaveBeenCalledWith({ admin: true }, '2026-11-10', { detachmentIds: ['d-own'] })
    expect(JSON.stringify(loadEndedStores.mock.calls)).not.toContain('d-other')
  })

  it('a head SA sees own + head-client stores only (closed head stores stripped), never an unrelated SA\'s', async () => {
    headClientIds = ['c-head']
    const ctx = await homeCtx({})
    expect([...ctx.detachmentIds].sort()).toEqual(['d-head-open', 'd-own'])
    await EndedManhoursCard({ ctx })
    const scoped = (loadEndedStores.mock.calls[0][2] as { detachmentIds: string[] }).detachmentIds
    expect([...scoped].sort()).toEqual(['d-head-open', 'd-own'])
  })

  it("an admin's ?as=<subject> preview shows the subject's stores (no head scope: it answers for the viewer)", async () => {
    viewerRoles = ['admin']
    headClientIds = ['c-head']
    const ctx = await homeCtx({ as: 'emp-subject' })
    expect(scopeCalls).toEqual(['emp-subject'])
    expect(ctx.previewEmployeeId).toBe('emp-subject')
    expect(ctx.detachmentIds).toEqual(['d-subject'])
    await EndedManhoursCard({ ctx })
    expect(loadEndedStores).toHaveBeenCalledWith({ admin: true }, '2026-11-10', { detachmentIds: ['d-subject'] })
  })

  it('the card has no id / param input of its own: only ctx is read', async () => {
    const ctx = await homeCtx({})
    await EndedManhoursCard({ ctx, detachmentIds: ['d-other'], as: 'emp-other', detachmentId: 'd-other' } as unknown as { ctx: RoleHomeContext })
    expect(loadEndedStores).toHaveBeenCalledWith({ admin: true }, '2026-11-10', { detachmentIds: ['d-own'] })
  })
})
