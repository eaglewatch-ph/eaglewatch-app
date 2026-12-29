import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
const loadList = vi.fn()
vi.mock('@/lib/accessibility/address-check/supervisor-loader', () => ({ loadSupervisorAddressList: (...a: unknown[]) => loadList(...a) }))
// a query builder that can be chained and awaited: every count is 0
const chain: Record<string, unknown> = { then: (res: (v: { count: number }) => void) => res({ count: 0 }) }
chain.select = () => chain
chain.in = () => chain
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: () => chain }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/dar/list-dar-rows', () => ({ listDarRows: async () => [] }))
vi.mock('@/lib/dar/compliance-summary', () => ({ computeComplianceSummary: () => ({ totalEnrolled: 0, submittedCount: 0, overdueCount: 0 }) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2027-01-24' }))
vi.mock('@/lib/deviations/compute-blocks', () => ({ computeDeviationBlocks: async () => ({ blocks: [] }) }))
vi.mock('@/lib/deviations/home-summary', () => ({ deriveDeviationFlag: () => ({ undermannedCount: 0, hasDeviation: false }) }))

import { addressesHref, getHomeCards } from './home-cards'

beforeEach(() => { loadList.mockReset(); loadList.mockResolvedValue({ ok: true, rows: [], liveSince: null, waitingCount: 1 }) })

const addressCard = (cards: Awaited<ReturnType<typeof getHomeCards>>) => cards.find((c) => c.key === 'addresses')!

describe('Home "Addresses to confirm" card', () => {
  it('with a detachment picked, counts only that detachment and the link keeps the pick (supervisor of A and B picks A)', async () => {
    const cards = await getHomeCards(['dA'], { userId: 'u1', previewEmployeeId: null, selectedDetId: 'dA' })
    expect(loadList).toHaveBeenCalledWith(expect.anything(), 'u1', 'count', null, { detachmentIds: ['dA'] })
    expect(addressCard(cards).href).toBe('/dashboard/supervisors-portal/addresses?det=dA')
  })

  it('with no pick the count is the whole supervisor (null) and the link has no det, exactly as before', async () => {
    const cards = await getHomeCards(['dA', 'dB'], { userId: 'u1', previewEmployeeId: null })
    expect(loadList).toHaveBeenCalledWith(expect.anything(), 'u1', 'count', null, { detachmentIds: null })
    expect(addressCard(cards).href).toBe('/dashboard/supervisors-portal/addresses')
  })

  it('an admin previewing a supervisor keeps both the pick and the supervisor in the link, URL-encoded', () => {
    expect(addressesHref({ userId: 'u1', previewEmployeeId: 'sup 1&x', selectedDetId: 'd/1' }))
      .toBe('/dashboard/supervisors-portal/addresses?det=d%2F1&sup=sup%201%26x')
    expect(addressesHref({ userId: 'u1', previewEmployeeId: 'sup-1' })).toBe('/dashboard/supervisors-portal/addresses?sup=sup-1')
  })
})

describe('Home card links', () => {
  const hrefs = async (...args: Parameters<typeof getHomeCards>) =>
    Object.fromEntries((await getHomeCards(...args)).map((c) => [c.key, c.href]))

  // Failure caught: the Guard Requests count opening the roster, which lists no requests.
  it('the requests card opens Movements & Requests, pre-scoped for a one-site scope', async () => {
    expect((await hrefs(['dA'])).requests).toBe('/dashboard/supervisors-portal/movements-requests?det=dA')
  })

  // Failure caught: a card link dropping the previewed officer / supervisor, so the target page asks to pick again.
  it('every card link keeps view and sup from the header', async () => {
    const links = await hrefs(['dA', 'dB'], null, { view: 'officer-1', sup: 'sup-1' })
    expect(links.requests).toBe('/dashboard/supervisors-portal/movements-requests?sup=sup-1&view=officer-1')
    expect(links.awol).toBe('/dashboard/supervisors-portal/roster?sup=sup-1&view=officer-1')
  })

  // Failure caught: a count over sites A and B opening a page narrowed to A (the counts never read ?dets= or ?client=).
  it('no card link forwards a narrowing the count did not use', async () => {
    const links = await hrefs(['dA', 'dB'], null, { dets: 'dA', client: 'c1' })
    expect(links).toEqual({
      requests: '/dashboard/supervisors-portal/movements-requests',
      dar: '/dashboard/supervisors-portal/daily-reports',
      awol: '/dashboard/supervisors-portal/roster',
      deviation: '/dashboard/supervisors-portal/manhour-deviation',
    })
  })
})
