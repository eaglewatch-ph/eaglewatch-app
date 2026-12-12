/**
 * The panel requests ONLY the keys its card reads, and uir_stats omits an unasked
 * key entirely. So a result loaded for card A is not merely stale for card B — it
 * is missing the field B's list `.map()`s over.
 *
 * `result` used to be plain state cleared inside the load effect, which early-returns
 * while the panel is closed. Closing a panel therefore LEFT the last card's result in
 * place, and the next panel's first render — before its own effect ran — called
 * cardList(B, resultOfA) and threw.
 *
 * Reproduced deterministically in a browser on main before the fix: open "Sites",
 * close it, open "UIRs per period" → TypeError, the panel does not open, and because
 * the section error boundary only resets via its Retry button EVERY later panel
 * stayed dead until a page reload.
 *
 * Asserted here at the component level: switching cards never hands one card's result
 * to another's list, in either order, closed in between or not.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { DetailPanel } from '../DetailPanel'
import type { View } from '@/lib/uir-stats/view'
import type { UirStatsParams } from '@/lib/uir-stats/params'
import { UIR_STATUSES } from '@/lib/uir-stats/types'
import type { UirStatsOptions } from '@/lib/uir-stats/options'

const getUirStatsAction = vi.fn()
const getUirStatsRowsAction = vi.fn()
vi.mock('@/app/dashboard/reports/securityassistant/uir/stats/actions', () => ({
  getUirStatsAction: (...a: unknown[]) => getUirStatsAction(...a),
  getUirStatsRowsAction: (...a: unknown[]) => getUirStatsRowsAction(...a),
}))

const TODAY = '2026-09-11'
const params: UirStatsParams = {
  from: '2026-06-15', to: '2026-09-11', by: 'month', basis: 'incident', cmp: false,
  status: [...UIR_STATUSES], risk: null, client: null, area: null, city: null, region: null,
  pc: null, det: null, store: null, sa: null, guard: null, reviewer: null, type: null,
  agency: null, ctrl: null, photos: null, gps: null, nosa: null, hour: null, dow: null, tbl: [],
}
const options = { clients: [], sas: [], reviewers: [], areas: [], cities: [], regions: [], pcs: [], incidentTypes: [] } as unknown as UirStatsOptions

const BASE = { kpis: { total: 10, pending: 1, approved: 5, decided: 6, red_blue: 2, sites: 2, guards: 3, with_photo: 4 }, top_sites: [] }
/** What the RPC returns for the `sites` card: NO series_status, because nobody asked. */
const SITES_RESULT = { ...BASE, sites: [{ site: 'Alpha', detachment_id: 'det-a', n: 6, client: 'McDonalds' }] }
/** What it returns for `period`: NO sites. */
const PERIOD_RESULT = { ...BASE, series_status: [{ bucket: '2026-08', status: 'approved', n: 6 }] }

const props = (view: View) => ({
  view, params, periodMode: 'status' as const, options, isAdmin: true, today: TODAY,
  onNavigate: vi.fn(), onClose: vi.fn(), onFilterPage: vi.fn(),
})

beforeEach(() => {
  getUirStatsAction.mockReset()
  getUirStatsRowsAction.mockReset()
  getUirStatsRowsAction.mockResolvedValue({ rows: [], hasMore: false })
})

/** Answer each request with the result matching the keys it actually asked for. */
function serveByKeys() {
  getUirStatsAction.mockImplementation(async (_search: string, keys: readonly string[]) => ({
    ok: true,
    data: { current: keys.includes('series_status') ? PERIOD_RESULT : SITES_RESULT, previous: null },
  }))
}

describe('DetailPanel never renders one card with another card’s result', () => {
  it('switching from sites to period does not throw and shows period’s own list', async () => {
    serveByKeys()
    const { rerender } = render(<DetailPanel {...props({ card: 'sites', drill: [] })} />)
    expect(await screen.findByText(/Site · all 1/)).toBeInTheDocument()

    // Close, then reopen on a card that reads a DIFFERENT key — the crashing sequence.
    rerender(<DetailPanel {...props(null as unknown as View)} />)
    rerender(<DetailPanel {...props({ card: 'period', drill: [] })} />)

    expect(await screen.findByText(/Outcome and period · all 4/)).toBeInTheDocument()
    expect(screen.queryByText(/Site · all/)).toBeNull()
  })

  it('the reverse order is equally safe', async () => {
    serveByKeys()
    const { rerender } = render(<DetailPanel {...props({ card: 'period', drill: [] })} />)
    expect(await screen.findByText(/Outcome and period · all 4/)).toBeInTheDocument()

    rerender(<DetailPanel {...props(null as unknown as View)} />)
    rerender(<DetailPanel {...props({ card: 'sites', drill: [] })} />)
    expect(await screen.findByText(/Site · all 1/)).toBeInTheDocument()
  })

  it('a response that arrives for a view the user has already left is never rendered', async () => {
    // The sites request never settles; period's does. The panel must show period.
    getUirStatsAction.mockImplementation(async (_s: string, keys: readonly string[]) => {
      if (!keys.includes('series_status')) await new Promise(() => {})   // hangs forever
      return { ok: true, data: { current: PERIOD_RESULT, previous: null } }
    })
    const { rerender } = render(<DetailPanel {...props({ card: 'sites', drill: [] })} />)
    rerender(<DetailPanel {...props({ card: 'period', drill: [] })} />)
    expect(await screen.findByText(/Outcome and period · all 4/)).toBeInTheDocument()
  })

  it('shows the loading skeleton, not a stale list, while the new card loads', async () => {
    let release: (v: unknown) => void = () => {}
    getUirStatsAction.mockImplementationOnce(async () => ({ ok: true, data: { current: SITES_RESULT, previous: null } }))
      .mockImplementationOnce(async () => { await new Promise((r) => { release = r }); return { ok: true, data: { current: PERIOD_RESULT, previous: null } } })

    const { rerender } = render(<DetailPanel {...props({ card: 'sites', drill: [] })} />)
    expect(await screen.findByText(/Site · all 1/)).toBeInTheDocument()

    rerender(<DetailPanel {...props({ card: 'period', drill: [] })} />)
    // The previous card's list must be gone immediately, not left on screen.
    await waitFor(() => expect(screen.queryByText(/Site · all/)).toBeNull())

    release(null)
    expect(await screen.findByText(/Outcome and period · all 4/)).toBeInTheDocument()
  })
})
