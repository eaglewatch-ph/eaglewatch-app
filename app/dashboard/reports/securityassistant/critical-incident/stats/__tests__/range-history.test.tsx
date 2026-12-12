/** @vitest-environment jsdom */
// Back / Forward step through the date ranges picked on CiStatsDashboard. A range change (period chip, start/end box)
// PUSHES a history entry while staying a NAVIGATING write (page.tsx reads from/to/by, so never shallow); any
// other filter keeps replace. Restoring an entry (popstate) must not push another, must resync the chips and
// date boxes from the URL, and must re-pick the automatic chart grouping for the restored range.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, act, fireEvent, screen, within } from '@testing-library/react'

const action = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => ({ ok: true, data: { current: {}, previous: null } })))
type Opts = { push?: boolean; shallow?: boolean } | undefined
const written = vi.hoisted(() => ({ calls: [] as Array<{ qs: string; opts: unknown }> }))
vi.mock('../actions', () => ({ getCiStatsAction: action, getCiStatsNowAction: vi.fn(async (..._a: unknown[]) => ({ error: 'stub' })) }))
vi.mock('@/components/uir-stats/useCiSaRates', () => ({ useCiSaRates: () => ({ status: 'off' }) }))
vi.mock('@/lib/use-url-params', () => ({
  useUrlParams: () => ({ writeParams: (fn: (q: URLSearchParams) => void, opts?: Opts) => { const q = new URLSearchParams(window.location.search); fn(q); written.calls.push({ qs: q.toString(), opts }) } }),
}))
vi.mock('@/lib/stats/tiered-store', () => ({
  useTieredStats: () => ({ current: {}, previous: null, viewOf: (keys: string[]) => (keys.includes('stage_split') ? { kpis: {}, stage_split: {} } : null), previousOf: () => null, view: () => null, status: () => 'idle', request: vi.fn(), requestKeys: vi.fn(), retry: vi.fn(), reset: vi.fn(), merge: vi.fn(), loading: false }),
}))

import CiStatsDashboard from '../CiStatsDashboard'
import type { CiStatsOptions } from '@/lib/ci-stats/options'

const OPTIONS = { clients: [], areas: [], cities: [], regions: [], pcs: [], sas: [], owners: [], resolvers: [], incidentTypes: [], mcdoClientId: null } as unknown as CiStatsOptions
const VIEWER = { isAdmin: true, isSa: false, userId: 'u1', employeeId: 'e1', ownFiledIds: [] } as never

const TODAY = '2026-11-06'
const MID = 'from=2026-10-01&to=2026-10-20' // 20 days: auto grouping = day
const WIDE = 'from=2026-01-01&to=2026-11-06' // 310 days: auto grouping = month

function mount(initialSearch: string) {
  window.history.replaceState(null, '', initialSearch ? `/?${initialSearch}` : '/')
  return render(<CiStatsDashboard initialNow={{ tiles: {}, generated_at: '2026-11-06T00:00:00Z' } as never} shell={{} as never} deferred={new Promise(() => {})} initialSearch={initialSearch} options={OPTIONS} targets={{} as never} assignableUsers={[]} viewer={VIEWER} today={TODAY} allStart={null} aiRatesHint={false} />)
}
async function popTo(search: string) {
  window.history.replaceState(null, '', `/?${search}`)
  await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')) })
}
const dateBoxes = () => Array.from(document.querySelectorAll<HTMLInputElement>('input[type="date"]'))
const groupBy = () => within(screen.getByLabelText('Group by')).getAllByRole('radio').find((r) => r.getAttribute('data-state') === 'on')?.textContent?.toLowerCase()
const lastWrite = () => written.calls.at(-1)!

beforeEach(() => { action.mockClear(); written.calls = [] })

describe('CiStatsDashboard: range changes push history, other filters replace', () => {
  it('a period chip click pushes, and still navigates (not shallow)', () => {
    mount(MID)
    fireEvent.click(screen.getAllByRole('button', { name: '7d' })[0])
    expect(written.calls).toHaveLength(1)
    expect(lastWrite().opts).toEqual({ push: true })
  })

  it('committing a start date box (blur) pushes', () => {
    mount(MID)
    const start = dateBoxes()[0]
    fireEvent.change(start, { target: { value: '2026-10-05' } })
    fireEvent.blur(start)
    expect(new URLSearchParams(lastWrite().qs).get('from')).toBe('2026-10-05')
    expect(lastWrite().opts).toEqual({ push: true })
  })

  it('committing an end date box (Enter) pushes', () => {
    mount(MID)
    const end = dateBoxes()[1]
    fireEvent.change(end, { target: { value: '2026-10-25' } })
    fireEvent.keyDown(end, { key: 'Enter' })
    expect(new URLSearchParams(lastWrite().qs).get('to')).toBe('2026-10-25')
    expect(lastWrite().opts).toEqual({ push: true })
  })

  it('a non-range filter (Group by) keeps replace', () => {
    mount(MID)
    fireEvent.click(within(screen.getByLabelText('Group by')).getByRole('radio', { name: /week/i }))
    expect(written.calls).toHaveLength(1)
    expect(lastWrite().opts).toEqual({ push: false })
  })
})

describe('CiStatsDashboard: Back / Forward restore the range from the URL', () => {
  it('Back resyncs the date boxes and the chart grouping, without pushing another entry', async () => {
    mount(WIDE)
    expect(dateBoxes().map((b) => b.value)).toEqual(['2026-01-01', '2026-11-06'])
    expect(groupBy()).toBe('month')
    await popTo(MID) // Back to the earlier, shorter range
    expect(dateBoxes().map((b) => b.value)).toEqual(['2026-10-01', '2026-10-20'])
    expect(groupBy()).toBe('day') // re-picked for the restored range, not left on Month
    expect(lastWrite().opts).toEqual({ push: false })
    await popTo(WIDE) // Forward
    expect(dateBoxes().map((b) => b.value)).toEqual(['2026-01-01', '2026-11-06'])
    expect(groupBy()).toBe('month')
    expect(written.calls.every((c) => (c.opts as Opts)?.push === false)).toBe(true)
  })

  it('Back reloads the data for the restored range', async () => {
    mount(WIDE)
    await popTo(MID)
    const search = new URLSearchParams((action.mock.calls.at(-1) as unknown as [string])[0])
    expect([search.get('from'), search.get('to')]).toEqual(['2026-10-01', '2026-10-20'])
  })
})
