// The monthly summary's page gate. Failures caught: a viewer the 7th-Day Duty tab turns away (no SA / supervisor role, or an admin whose SA reports
// are view-restricted, even holding the SA role) reading the summary; an allowed SA turned away; a made-up ?month= reaching the database;
// "Borrow a guard" offered to someone who may not file a movement.
// Then the Excel download of the same summary: a file for a viewer the page turns away, another month than asked for, an empty sheet for a failed read.
// Last, the duty tab's own wiring: whose list starts with "Confirm today" ticked.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ roles: [] as string[], canView: true, editDeployment: true, load: vi.fn(async (): Promise<{ ok: true; data: never[] } | { error: string }> => ({ ok: true, data: [] })), rpc: vi.fn() }))

// The digest is what Next's real redirect carries, so a route's catch lets it through.
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw Object.assign(new Error(`redirect ${to}`), { digest: 'NEXT_REDIRECT' }) } }))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'u-viewer' }) }))
vi.mock('@/lib/settings/get-display-prefs', () => ({ getCurrentUserRoles: async () => m.roles }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => null, canViewSection: () => m.canView, canEditSection: (_a: unknown, s: string) => s !== 'deployment' || m.editDeployment }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: async () => ({}) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2027-02-15' }))
vi.mock('@/lib/seven-day/load', () => ({
  loadSevenDayStatus: async () => ({ ok: true, data: { active: true, floor: '2026-12-03', paused: false } }),
  loadSevenDayOpen: async () => ({ ok: true, data: { groups: [], truncated: false, advance: [], advanceTotal: 0 } }),
  loadSevenDayPage: async () => ({ ok: true, data: { groups: [] } }),
  loadViewerSites: async () => ({ ok: true, data: ['det1'] }),
  loadSaSites: async () => ({ ok: true, data: ['det1'] }),
  loadSevenDayById: async () => ({ ok: true, data: null }),
}))
// The real head lookup runs; only the database answer is made up.
vi.mock('server-only', () => ({}))
// The duty tab reads the layout to draw from the request.
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc: m.rpc }) }))
vi.mock('@/lib/seven-day/payroll-options', () => ({ loadPayrollPickerOptions: async () => ({ ok: true, data: [] }) }))
vi.mock('../noncompliance-loader', () => ({
  defaultPeriod: () => ({ start: '2027-01-16', end: '2027-02-15' }),
  loadNonComplianceData: async () => ({ dutyWarnings: [], loadError: null, saOptions: [], canFilterBySa: false, detachments: [], scopeDetachmentIds: [] }),
}))
vi.mock('@/components/seven-day/SevenDayQueue', () => ({ default: () => null }))
vi.mock('@/components/seven-day/PayrollListButton', () => ({ PayrollListButton: () => null }))
vi.mock('@/lib/seven-day/summary-load', () => ({ loadSevenDaySummary: m.load }))
vi.mock('@/components/nav/McDonaldsTabBar', () => ({ default: () => null }))
vi.mock('@/components/nav/PlanetSportsTabBar', () => ({ default: () => null }))
vi.mock('@/components/seven-day/SevenDaySummary', () => ({ SevenDaySummary: () => null }))

import SevenDayQueue from '@/components/seven-day/SevenDayQueue'
import { SevenDaySummary } from '@/components/seven-day/SevenDaySummary'
import { SevenDaySummaryTab } from '../seven-day-summary-tab'
import { SevenDayTab } from '../seven-day-tab'
import { GET } from '../../mcdonalds/seven-day-duty/summary/xlsx/route'

const open = (month?: string) => SevenDaySummaryTab({ clientKind: 'mcdonalds', searchParams: Promise.resolve({ month }) })

beforeEach(() => {
  m.roles = ['sa']
  m.canView = true
  m.editDeployment = true
  m.load.mockClear()
})

describe('7th-day monthly summary gate', () => {
  it('lets an SA in and reads the month asked for', async () => {
    await open('2026-12')
    expect(m.load).toHaveBeenCalledWith('mcdonalds', '2026-12')
  })

  it.each(['2026-11', '2027-03', 'nonsense'])('reads the current month for ?month=%s', async (month) => {
    await open(month)
    expect(m.load).toHaveBeenCalledWith('mcdonalds', '2027-02')
  })

  it('turns away a viewer with neither role, and a view-restricted admin who is also an SA', async () => {
    m.roles = ['guard']
    await expect(open()).rejects.toThrow('redirect /dashboard')
    m.roles = ['super_admin', 'sa']
    m.canView = false
    await expect(open()).rejects.toThrow('redirect /dashboard')
    expect(m.load).not.toHaveBeenCalled()
  })

  it.each([
    ['an SA', ['sa'], true, false],
    ['an admin without Deployment edit', ['admin'], false, false],
    ['an admin with Deployment edit', ['admin'], true, true],
  ])('offers "Borrow a guard" rightly to %s', async (_who, roles, editDeployment, canBorrow) => {
    m.roles = roles
    m.editDeployment = editDeployment
    expect(find(await open(), SevenDaySummary)?.props?.canBorrow).toBe(canBorrow)
  })
})

describe('7th-day monthly summary Excel file', () => {
  const download = (month: string) => GET(new Request(`http://localhost/summary/xlsx?month=${month}`))

  it('gives an allowed viewer the file of the month asked for', async () => {
    const res = await download('2027-01')
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toContain('spreadsheetml')
    expect(res.headers.get('Content-Disposition')).toContain('7th-day-duty-summary-mcdonalds-2027-01.xlsx')
    expect(m.load).toHaveBeenCalledWith('mcdonalds', '2027-01')
  })

  it('gives a viewer the page turns away no file', async () => {
    m.roles = ['guard']
    await expect(download('2027-01')).rejects.toThrow('redirect /dashboard')
    expect(m.load).not.toHaveBeenCalled()
  })

  it('refuses a month that is not offered', async () => {
    const res = await download('2026-11')
    expect(res.status).toBe(400)
  })

  it('answers an error, not an empty file, when the month cannot be read', async () => {
    m.load.mockResolvedValueOnce({ error: 'Could not load the 7th-day duty summary.' })
    const res = await download('2027-01')
    expect(res.status).toBe(500)
    expect(res.headers.get('Content-Type')).toContain('text/plain')
  })
})

// The page returns a React element tree; find an element of one component in it (nothing is rendered).
type El = { type?: unknown; props?: { children?: unknown; ownList?: boolean; canBorrow?: boolean } }
function find(node: unknown, type: unknown): El | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) { for (const c of node) { const f = find(c, type); if (f) return f } return null }
  const el = node as El
  return el.type === type ? el : find(el.props?.children, type)
}

// A head SA's unfiltered list is the whole client. A head lookup that FAILED must not read as "not a head": the viewer's sites still cover the
// client, so its cases would start ticked and one tap would file them all.
describe('7th-day duty tab: whose list starts ticked', () => {
  it.each([
    ['who is head of no client', { data: [], error: null }, true],
    ['who is a head SA', { data: ['c1'], error: null }, false],
    ['whose head lookup failed', { data: null, error: { message: 'boom' } }, false],
  ])('for an SA %s', async (_who, head, ownList) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    m.rpc.mockResolvedValue(head)
    const tree = await SevenDayTab({ clientKind: 'mcdonalds', searchParams: Promise.resolve({}) })
    expect(find(tree, SevenDayQueue)?.props?.ownList).toBe(ownList)
  })
})
