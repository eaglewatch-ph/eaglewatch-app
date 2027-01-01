// @vitest-environment node
// Who gets a saved order's PDF, a pack or a signed copy, and what its page says counts today. The view rule itself runs; only
// the session and the reads are mocked.
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import { GET as batchPdf } from '../../batch/[batchId]/pdf/route'
import { GET as file } from '../files/[fileId]/route'
import OrderPage from '../page'
import { GET as orderPdf } from '../pdf/route'

const m = vi.hoisted(() => ({ access: vi.fn(), loadOrder: vi.fn(), loadBatch: vi.fn(), siteOrders: vi.fn(), sign: vi.fn() }))

const ORDER = '11111111-1111-4111-8111-111111111111'
const OTHER_ORDER = '22222222-2222-4222-8222-222222222222'
const FILE = '33333333-3333-4333-8333-333333333333'
const KEY = '44444444-4444-4444-8444-444444444444'

/** The one stored link: FILE is on ORDER. The query answers a row only when every filter it was given fits. */
const LINK: Record<string, unknown> = { order_id: ORDER, file_id: FILE, promotion_order_files: { path: 'scan.pdf' } }
function links() {
  const filters: [string, string][] = []
  const query = {
    select: () => query,
    eq: (column: string, value: string) => { filters.push([column, value]); return query },
    maybeSingle: async () => ({ data: filters.every(([c, v]) => LINK[c] === v) ? LINK : null, error: null }),
  }
  return query
}

vi.mock('next/navigation', () => ({
  usePathname: () => '/', useRouter: () => ({}), useSearchParams: () => new URLSearchParams(),
  redirect: (to: string) => { throw Object.assign(new Error('redirect'), { digest: `NEXT_REDIRECT;replace;${to};307;` }) },
}))
vi.mock('@/lib/admin-rbac/access', async (original) => ({ ...(await original<object>()), getAdminAccess: m.access }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: links }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ storage: { from: () => ({ createSignedUrl: m.sign }) } }) }))
vi.mock('@/lib/promotion-order/records', async (original) => ({
  ...(await original<object>()),
  loadOrder: m.loadOrder, loadBatch: m.loadBatch, loadSiteOrders: m.siteOrders, loadOrderFiles: async () => [],
}))
vi.mock('../SignedCopies', () => ({ SignedCopies: () => null }))
vi.mock('../CancelOrder', () => ({ CancelOrder: () => null }))
vi.mock('@react-pdf/renderer', () => ({ renderToBuffer: async () => Buffer.from('%PDF') }))
vi.mock('@/lib/promotion-order/pdf/PromotionOrderPack', () => ({ default: () => null }))
vi.mock('@/lib/promotion-order/pdf/CoverSheet', () => ({ coverData: () => ({}) }))

const admin = (...hidden: string[]): AdminAccess => ({
  userId: ORDER, roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true, isActive: true,
  classifications: ['operations'], restrictions: new Set(hidden.map((section) => `operations:${section}:all`)),
} as unknown as AdminAccess)

const order = { id: ORDER, number: 'PO-2027-0001', state: 'waiting', header: {} }
const request = new Request('https://app.test/')
const routes = [
  ['order PDF', () => orderPdf(request, { params: Promise.resolve({ orderId: ORDER }) }), 200],
  ['pack PDF', () => batchPdf(request, { params: Promise.resolve({ batchId: KEY }) }), 200],
  ['signed copy', () => file(request, { params: Promise.resolve({ orderId: ORDER, fileId: FILE }) }), 302],
] as const

beforeEach(() => {
  vi.clearAllMocks()
  m.loadOrder.mockResolvedValue(order)
  m.loadBatch.mockResolvedValue([order])
  m.sign.mockResolvedValue({ data: { signedUrl: 'https://files.test/signed' }, error: null })
})

describe.each(routes)('%s', (_name, get, allowed) => {
  // catches: a route without the view rule, or one that lets Materials view stand in for it
  it('sends away a viewer with Materials but neither Clients nor HR, and reads nothing', async () => {
    m.access.mockResolvedValue(admin('clients', 'human-resources'))
    await expect(get()).rejects.toMatchObject({ digest: expect.stringContaining('NEXT_REDIRECT') })
    expect(m.loadOrder).not.toHaveBeenCalled()
    expect(m.loadBatch).not.toHaveBeenCalled()
    expect(m.sign).not.toHaveBeenCalled()
  })

  // catches: a route that asks for Materials, which would refuse an HR viewer
  it('answers a viewer with HR view and no Materials', async () => {
    m.access.mockResolvedValue(admin('clients', 'materials'))
    expect((await get()).status).toBe(allowed)
  })
})

// catches: a link query without the order filter, which would open another order's file under this order's address
it('is 404 for a file that is not on the order in the address', async () => {
  m.access.mockResolvedValue(admin())
  const answer = await file(request, { params: Promise.resolve({ orderId: OTHER_ORDER, fileId: FILE }) })
  expect(answer.status).toBe(404)
  expect(m.sign).not.toHaveBeenCalled()
})

// catches: the page of a joint order saying what counts today for its first detachment only
it('shows the order in force of every detachment the order covers', async () => {
  m.access.mockResolvedValue(admin())
  const saved = (id: string, number: string, orderDate: string, state: string, ...sites: string[]) => ({
    id, number, kind: 'app', orderDate, state, createdAt: orderDate, madeOn: orderDate, peopleListed: true, header: null,
    requestKey: KEY, version: 1, signatures: [], sites: sites.map((s) => ({ detachmentId: s, name: `Site ${s}`, location: null, lines: [] })),
  })
  const joint = saved(ORDER, 'PO-2026-0003', '2026-12-01', 'waiting', 'a', 'b')
  m.loadOrder.mockResolvedValue(joint)
  m.siteOrders.mockResolvedValue({
    orders: [joint, saved(OTHER_ORDER, 'PO-2026-0001', '2026-01-05', 'signed', 'a'), saved(FILE, 'PO-2026-0002', '2026-02-05', 'signed', 'b')],
    waivers: [],
  })
  const html = renderToStaticMarkup(await OrderPage({ params: Promise.resolve({ orderId: ORDER }) }))
  for (const text of ['Counts today: PO-2026-0001', 'For Site a.', 'Counts today: PO-2026-0002', 'For Site b.']) expect(html).toContain(text)
})
