import type { ReactElement } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Owner decision 2026-10-06 (E2): pages whose own gate admits supervisor /
// admin / sa must admit the admin tier (super_admin, department_manager)
// explicitly via isAdminRole — not only through the 'admin' role that is
// injected at write time. Each viewer below carries NO 'admin' role, so only
// the explicit predicate lets them in. The real pages run; only the data
// layer is faked (every table resolves empty, except profiles → the viewer's
// roles and guard_soundoffs → one record, so the detail page reaches its gate).

let viewerRoles: string[] = []

vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => ({ id: 'u-viewer' })),
  // The pages read ACTIVE roles through getMyActiveRoles (#2093); the viewer in these tests is an active account.
  getMyActiveRoles: vi.fn(async () => viewerRoles),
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
      const result =
        table === 'profiles' ? { data: { status: 'active', roles: viewerRoles }, error: null }
        : table === 'guard_soundoffs' ? { data: { id: 'so-1', detachment_id: 'd-1' }, error: null }
        : { data: null, error: null }
      const chain: any = new Proxy({}, {
        get: (_, prop) => prop === 'then'
          ? (res: (v: unknown) => unknown) => res(result)
          : () => chain,
      })
      return chain
    },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => client()) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => client()) }))
// The own-employee lookup (the viewer's own DTR cells) is irrelevant here and would read through the mocked service-role client.
vi.mock('@/lib/dtr/own-record', () => ({ viewerOwnEmployeeIds: async () => [] }))

vi.mock('@/components/reports/dmc/DtrPivotTable', () => ({ default: function DtrPivotTable() { return null } }))
import DtrPivotTable from '@/components/reports/dmc/DtrPivotTable'

// Everything past the gate is irrelevant here — keep the imports cheap.
vi.mock('@/components/nav/McDonaldsTabBar', () => ({ default: () => null }))
vi.mock('@/components/nav/PlanetSportsTabBar', () => ({ default: () => null }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ SetBreadcrumbs: () => null }))
vi.mock('@/lib/dtr-scope', async (orig) => ({
  ...(await orig<object>()),
  getAccessibleDetachmentIds: vi.fn(async () => []),
  getSaActionableDetachmentIds: vi.fn(async () => []),
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(async () => null),
  canEditSection: () => true,
}))
// The SA pages now call requireSectionViewPage; this file is about the admin-tier page gates, not the section gate.
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: vi.fn(async () => ({ isAdmin: false, roles: [] })) }))
vi.mock('../soundoff-page-data', () => ({ buildSoundoffPageData: vi.fn(async () => ({})) }))
vi.mock('@/lib/settings/get-display-prefs', () => ({ getCurrentUserRoles: vi.fn(async () => viewerRoles) }))
vi.mock('../manhour-deviation-loader', () => ({ loadManhourDeviationData: vi.fn(async () => { throw new Error('past the gate') }) }))
vi.mock('../noncompliance-loader', () => ({
  defaultPeriod: () => ({ start: '2026-09-06', end: '2026-10-06' }),
  loadNonComplianceData: vi.fn(async () => { throw new Error('past the gate') }),
}))
vi.mock('@/lib/client-exams/loader', () => ({ loadClientExamSummary: vi.fn(async () => { throw new Error('past the gate') }) }))

import { buildSoundoffPageData } from '../soundoff-page-data'
import { loadManhourDeviationData } from '../manhour-deviation-loader'
import { loadNonComplianceData } from '../noncompliance-loader'
import { loadClientExamSummary } from '@/lib/client-exams/loader'
import { getSaActionableDetachmentIds } from '@/lib/dtr-scope'
import McdoDtr from '../../mcdonalds/dtr/page'
import PsDtr from '../../planet-sports/dtr/page'
import McdoSoundoff from '../../mcdonalds/soundoff/page'
import PsSoundoff from '../../planet-sports/soundoff/page'
import McdoNonCompliance from '../../mcdonalds/noncompliance/page'
import PsNonCompliance from '../../planet-sports/noncompliance/page'
import McdoManhour from '../../mcdonalds/manhour-deviation/page'
import PsManhour from '../../planet-sports/manhour-deviation/page'
import McdoExamSummary from '../../mcdonalds/exam-summary/page'
import { GET as examSummaryExport } from '../../mcdonalds/exam-summary/export/route'
import EmployeeDeviations from '@/app/dashboard/employees/[id]/deviations/page'
import EmployeeConsecutiveDuty from '@/app/dashboard/employees/[id]/consecutive-duty/page'
import GuardSoundoffDetail from '@/app/dashboard/reports/guard/soundoff/[id]/page'

const sp = { searchParams: Promise.resolve({}) }
const idParams = { params: Promise.resolve({ id: 'x-1' }), searchParams: Promise.resolve({}) }

const GATES = [
  ["McDonald's sound-off", () => McdoSoundoff(sp)],
  ['Planet Sports sound-off', () => PsSoundoff(sp)],
  ["McDonald's manhour deviation", () => McdoManhour(sp)],
  ['Planet Sports manhour deviation', () => PsManhour(sp)],
  ["McDonald's exam summary", () => McdoExamSummary(sp)],
  ["McDonald's exam summary export", () => examSummaryExport(new Request('http://localhost/x'))],
  ['employee deviations', () => EmployeeDeviations(idParams)],
  ['employee consecutive duty', () => EmployeeConsecutiveDuty(idParams)],
  ['guard sound-off detail', () => GuardSoundoffDetail(idParams)],
] as const

// A viewer who got PAST the gate may still hit an unrelated error from the
// faked data — that is fine. What must never happen is the gate's own redirect.
async function gateOutcome(run: () => unknown): Promise<string | null> {
  try { await run() } catch (e) { return e instanceof Error ? e.message : String(e) }
  return null
}

beforeEach(() => { viewerRoles = [] })

describe.each(GATES)('%s gate', (_name, run) => {
  it.each([['super_admin'], ['department_manager']])(
    'admits a %s that carries no admin role',
    async (role) => {
      viewerRoles = [role]
      expect(await gateOutcome(run)).not.toBe('redirect /dashboard')
    },
  )

  it('redirects a plain guard to /dashboard', async () => {
    viewerRoles = ['guard']
    expect(await gateOutcome(run)).toBe('redirect /dashboard')
  })
})

// The DTR pages have no redirect gate: the admin tier's wide read view (every
// store + the SA filter) is the `canBrowseAllStores` allowance, which must
// not depend on the injected 'admin' role either.
function findElement(node: unknown, type: unknown): ReactElement | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const n of node) { const hit = findElement(n, type); if (hit) return hit }
    return null
  }
  const el = node as ReactElement<{ children?: unknown }>
  if (el.type === type) return el
  return findElement(el.props?.children, type)
}

describe.each([["McDonald's DTR", McdoDtr], ['Planet Sports DTR', PsDtr]] as const)('%s browse-all-stores allowance', (_name, Page) => {
  async function showSaFilter(roles: string[]) {
    viewerRoles = roles
    const tree = await Page({ searchParams: Promise.resolve({}) })
    const table = findElement(tree, DtrPivotTable)
    expect(table).not.toBeNull()
    return (table!.props as { showSaFilter: boolean }).showSaFilter
  }

  it.each([['super_admin'], ['department_manager']])('lets a %s browse every store', async (role) => {
    expect(await showSaFilter([role])).toBe(true)
  })

  // Row-scoped RLS: a supervisor reads only their own stores, so no whole-client browse / SA filter.
  it('does not let a pure supervisor browse every store', async () => {
    expect(await showSaFilter(['supervisor'])).toBe(false)
  })

  it('does not let a plain guard browse every store', async () => {
    expect(await showSaFilter(['guard'])).toBe(false)
  })
})

// Row-scoped RLS: the sound-off loader gets isAdmin = the admin tier ONLY, so a supervisor (who holds no wider read
// than their own sites) is scoped to their own stores instead of seeing every other store as "no sound-off".
describe.each([["McDonald's sound-off", McdoSoundoff], ['Planet Sports sound-off', PsSoundoff]] as const)('%s loader scope', (_name, Page) => {
  async function loaderIsAdmin(roles: string[]) {
    viewerRoles = roles
    vi.mocked(buildSoundoffPageData).mockClear()
    await Page(sp).catch(() => undefined)
    const call = vi.mocked(buildSoundoffPageData).mock.calls[0]
    expect(call).toBeDefined()
    return call[0].isAdmin
  }

  it('a pure supervisor is not unscoped', async () => {
    expect(await loaderIsAdmin(['supervisor'])).toBe(false)
  })

  it('an SA is not unscoped', async () => {
    expect(await loaderIsAdmin(['sa', 'supervisor'])).toBe(false)
  })

  it.each([['super_admin'], ['department_manager']])('a %s keeps the whole client', async (role) => {
    expect(await loaderIsAdmin([role])).toBe(true)
  })
})

// R1-F2: every report that reads row-scoped tables as the viewer (compute_dtr_shift_sums / non_compliance_view /
// client_exam_duty_* RPCs) is handed isAdmin = the ADMIN TIER only, so a supervisor is scoped to their own stores.
const SCOPED_LOADERS = [
  ["McDonald's manhour deviation", () => McdoManhour(sp), loadManhourDeviationData],
  ['Planet Sports manhour deviation', () => PsManhour(sp), loadManhourDeviationData],
  ["McDonald's non-compliance", () => McdoNonCompliance(sp), loadNonComplianceData],
  ['Planet Sports non-compliance', () => PsNonCompliance(sp), loadNonComplianceData],
  ["McDonald's exam summary", () => McdoExamSummary(sp), loadClientExamSummary],
  ["McDonald's exam summary export", () => examSummaryExport(new Request('http://localhost/x')), loadClientExamSummary],
] as const

describe.each(SCOPED_LOADERS)('%s loader scope', (_name, run, loader) => {
  async function loaderIsAdmin(roles: string[]) {
    viewerRoles = roles
    vi.mocked(loader as never as () => unknown).mockClear?.()
    await Promise.resolve(run()).catch(() => undefined)
    const call = vi.mocked(loader as never as (...a: unknown[]) => unknown).mock.calls[0] as [{ isAdmin: boolean }] | undefined
    expect(call).toBeDefined()
    return call![0].isAdmin
  }

  it('a pure supervisor is not unscoped', async () => {
    expect(await loaderIsAdmin(['supervisor'])).toBe(false)
  })

  it('an SA who also holds supervisor is not unscoped', async () => {
    expect(await loaderIsAdmin(['sa', 'supervisor'])).toBe(false)
  })

  it('the admin tier keeps the whole client', async () => {
    expect(await loaderIsAdmin(['super_admin'])).toBe(true)
  })
})

describe.each([
  ["McDonald's exam summary", () => McdoExamSummary(sp)],
  ["McDonald's exam summary export", () => examSummaryExport(new Request('http://localhost/x'))],
] as const)('%s accessible-store scope', (_name, run) => {
  it('asks for a supervisor\'s own stores (isAdmin false), the admin tier gets null scope (isAdmin true)', async () => {
    for (const [roles, expected] of [[['supervisor'], false], [['super_admin'], true]] as const) {
      viewerRoles = [...roles]
      vi.mocked(getSaActionableDetachmentIds).mockClear()
      await Promise.resolve(run()).catch(() => undefined)
      expect(vi.mocked(getSaActionableDetachmentIds).mock.calls[0]?.[2]).toBe(expected)
    }
  })
})
