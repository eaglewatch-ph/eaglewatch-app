/** @vitest-environment jsdom */
// The drill panel's "Share" column used to divide EVERY card's list by
// `kpis.total`. That is only right when the rows partition the cohort's UIRs.
// The waterfall's opening backlog is a stock from BEFORE the period, so a quiet
// month sitting on a big backlog printed shares over 100 % — 1,000 % in the
// review's example. `dq` is worse: three of its rows count SITES, not UIRs.
//
// The rule is the same one #1118 settled for zero denominators: a share that
// cannot be computed is a dash, not a number.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import { DetailPanel } from '../DetailPanel'
import { defaultRange, type UirStatsParams } from '@/lib/uir-stats/params'
import type { UirStatsOptions } from '@/lib/uir-stats/options'
import type { UirStatsResult } from '@/lib/uir-stats/types'

const getUirStatsAction = vi.fn()
const getUirStatsRowsAction = vi.fn()
vi.mock('@/app/dashboard/reports/securityassistant/uir/stats/actions', () => ({
  getUirStatsAction: (...a: unknown[]) => getUirStatsAction(...a),
  getUirStatsRowsAction: (...a: unknown[]) => getUirStatsRowsAction(...a),
}))

const TODAY = '2026-09-11'
const params: UirStatsParams = {
  ...defaultRange(TODAY), by: 'day', basis: 'incident', cmp: false,
  status: ['pending', 'for_revision', 'approved', 'rejected'], risk: null, client: null, area: null, city: null,
  region: null, pc: null, det: null, store: null, sa: null, guard: null, reviewer: null, type: null,
  agency: null, ctrl: null, photos: null, gps: null, nosa: null, hour: null, dow: null, tbl: [],
}
const options = { clients: [], areas: [], cities: [], regions: [], pcs: [], sas: [], reviewers: [], incidentTypes: [], mcdoClientId: null } as unknown as UirStatsOptions

/** 20 UIRs in the period, sitting on an opening backlog of 200. */
const RESULT = {
  kpis: { total: 20, pending: 205, decided: 15, approved: 10, rejected: 5, red_blue: 0 },
  top_sites: [],
  backlog: { waterfall: { opening: 200, new: 20, approved: 10, rejected: 5, other: 0, closing: 205 }, per_day: [] },
} as unknown as UirStatsResult

function renderPanel(card: string) {
  return render(
    <DetailPanel view={{ card, drill: [] }} params={params} periodMode="status" options={options} isAdmin today={TODAY}
      onNavigate={() => {}} onClose={() => {}} onFilterPage={() => {}} />,
  )
}

/** The third cell of the row whose first cell reads `label`. */
function shareOf(label: string): string {
  const cell = screen.getByText(label).closest('tr') as HTMLElement
  return (within(cell).getAllByRole('cell')[2].textContent ?? '').replace(/\s+/g, ' ').trim()
}

beforeEach(() => {
  getUirStatsAction.mockReset()
  getUirStatsRowsAction.mockReset()
  getUirStatsAction.mockResolvedValue({ data: { current: RESULT } })
  getUirStatsRowsAction.mockResolvedValue({ rows: [], hasMore: false })
})

describe('DetailPanel — what the share column divides by', () => {
  it('does not print 1,000 % for an opening backlog', async () => {
    renderPanel('waterfall')
    await waitFor(() => expect(screen.getByText('Opening backlog')).toBeTruthy())
    // 200 / 20 would have been 1,000 %.
    expect(shareOf('Opening backlog')).toBe('—')
    expect(shareOf('Filed in period')).toBe('—')
    expect(screen.queryByText(/1,000/)).toBeNull()
  })

  it('labels the column so a dash is not mistaken for missing data', async () => {
    renderPanel('waterfall')
    await waitFor(() => expect(screen.getByText('Opening backlog')).toBeTruthy())
    expect(screen.getByRole('columnheader', { name: 'Share' })).toBeTruthy()
  })

  it('still shows a real share where the rows do partition the cohort', async () => {
    getUirStatsAction.mockResolvedValue({
      data: { current: { ...RESULT, status_split: { pending: 5, for_revision: 0, approved: 10, rejected: 5 } } },
    })
    renderPanel('status')
    await waitFor(() => expect(screen.getByText('For revision')).toBeTruthy())
    expect(shareOf('For revision')).toBe('0.0 %')
    expect(shareOf('Rejected')).toBe('25.0 %')
  })

  it('names the denominator when it is not the cohort total', async () => {
    getUirStatsAction.mockResolvedValue({
      data: { current: { ...RESULT, backlog_age: { lt1d: 5, d1_3: 100, d3_7: 50, gt7: 50 } } },
    })
    renderPanel('backlog-age')
    await waitFor(() => expect(screen.getByText('Under a day')).toBeTruthy())
    expect(screen.getByRole('columnheader', { name: 'Share of pending' })).toBeTruthy()
    // 100 of 205 pending — NOT of the 20 UIRs filed in the period.
    expect(shareOf('1–3 days')).toBe('48.8 %')
  })
})
