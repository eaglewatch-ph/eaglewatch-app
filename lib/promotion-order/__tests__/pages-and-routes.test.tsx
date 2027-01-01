import { beforeEach, describe, expect, it, vi } from 'vitest'

// The old Promotion Order addresses: where each viewer is sent.
const h = vi.hoisted(() => ({
  views: [] as string[],
  newest: vi.fn(),
  exportGate: vi.fn(async (): Promise<Response | null> => null),
}))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw Object.assign(new Error(to), { digest: `NEXT_REDIRECT;replace;${to}` }) },
  notFound: () => { throw new Error('NEXT_NOT_FOUND') },
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => {} }))
vi.mock('@/lib/export-auth', () => ({ requireAdminExportAccess: h.exportGate }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => ({ isAdmin: true }),
  canViewSection: (_access: unknown, section: string) => h.views.includes(section),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  passesSectionView: (_access: unknown, section: string) => h.views.includes(section),
  requireSectionEdit: vi.fn(),
}))
vi.mock('@/lib/promotion-order/records', () => ({ newestPrintableOrder: h.newest }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))

import DetPage from '@/app/dashboard/admin/clients/detachments/[id]/promotion-order/page'
import { GET as detGet } from '@/app/dashboard/admin/clients/detachments/[id]/promotion-order/download/route'
import EmpPage from '@/app/dashboard/admin/human-resources/employees/[id]/promotion-order/page'
import { GET as empGet } from '@/app/dashboard/admin/human-resources/employees/[id]/promotion-order/download/route'

const SITE = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const PAGES = '/dashboard/admin/materials/promotion-order'
const params = (id: string) => ({ params: Promise.resolve({ id }) })
/** Where a page or route sends the viewer. */
const sentTo = (run: Promise<unknown>) => run.then(() => null, (e: Error) => e.message)
const detPage = (dets?: string) => sentTo(DetPage({ ...params(SITE), searchParams: Promise.resolve({ dets }) }))
const detDownload = () => detGet(new Request('https://app.test/x'), params(SITE))

beforeEach(() => {
  h.views = ['clients', 'materials']
  h.newest.mockReset().mockResolvedValue({ id: 'order-1' })
  h.exportGate.mockClear()
})

describe('old address of a detachment', () => {
  it('goes to the site page, or to Make when more sites were named', async () => {
    expect(await detPage()).toBe(`${PAGES}/site/${SITE}`)
    expect(await detPage(SITE)).toBe(`${PAGES}/site/${SITE}`)
    expect(await detPage(`${SITE},${OTHER},x&y=1`)).toBe(`${PAGES}/make?sites=${SITE},${OTHER}`)
  })

  // A viewer without Materials would be sent to a page that turns them away.
  it('goes to the Supervisors tab without Materials', async () => {
    h.views = ['clients']
    expect(await detPage(`${SITE},${OTHER}`)).toBe(`/dashboard/admin/clients/detachments/${SITE}?tab=supervisors`)
  })

  it('turns away a viewer with view of neither Clients nor HR', async () => {
    h.views = ['materials']
    expect(await detPage()).toBe('/dashboard')
    expect((await detDownload()).status).toBe(403)
    expect(h.newest).not.toHaveBeenCalled()
  })

  it('downloads the newest saved order, also without Materials', async () => {
    h.views = ['clients']
    expect(await sentTo(detDownload())).toBe(`${PAGES}/order-1/pdf`)
  })

  it('says so when there is no saved order', async () => {
    h.newest.mockResolvedValue(null)
    const res = await detDownload()
    expect(res.status).toBe(404)
    expect(await res.text()).toBe('No saved order yet. Make one under Materials, Promotion Order.')
  })
})

describe('old address of an employee', () => {
  const list = `/dashboard/admin/human-resources/employees/${SITE}?tab=supervisor-profile#promotion-orders`

  it('goes to the order list on the profile, page and download', async () => {
    h.views = ['human-resources']
    expect(await sentTo(EmpPage(params(SITE)))).toBe(list)
    expect(await sentTo(empGet(new Request('https://app.test/x'), params(SITE)))).toBe(list)
    expect(h.exportGate).toHaveBeenCalledWith('human-resources')
  })

  it('passes the refusal of the HR gate on', async () => {
    h.exportGate.mockResolvedValueOnce(new Response('Forbidden', { status: 403 }))
    expect((await empGet(new Request('https://app.test/x'), params(SITE))).status).toBe(403)
  })
})
