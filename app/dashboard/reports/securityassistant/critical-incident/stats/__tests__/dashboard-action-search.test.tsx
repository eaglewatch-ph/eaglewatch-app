/** @vitest-environment jsdom */
// The All chip turns compare off while the window before `from` ends before the earliest record. The server
// page already skips the previous-window query then; these pin the CLIENT loads (a filter change, a
// back/forward, and the tiered sections' fetchKeys) doing the same, while the URL keeps cmp=1.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, act } from '@testing-library/react'

const action = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => ({ ok: true, data: { current: {}, previous: null } })))
const written = vi.hoisted(() => ({ qs: [] as string[] }))
const captured = vi.hoisted(() => ({ fetchKeys: null as null | ((keys: string[]) => Promise<unknown>) }))
vi.mock('../actions', () => ({ getCiStatsAction: action, getCiStatsNowAction: vi.fn(async (..._a: unknown[]) => ({ error: 'stub' })) }))
vi.mock('@/components/uir-stats/useCiSaRates', () => ({ useCiSaRates: () => ({ status: 'off' }) }))
vi.mock('@/lib/use-url-params', () => ({
  useUrlParams: () => ({ writeParams: (fn: (q: URLSearchParams) => void) => { const q = new URLSearchParams(window.location.search); fn(q); written.qs.push(q.toString()) } }),
}))
vi.mock('@/lib/stats/tiered-store', () => ({
  useTieredStats: (o: { fetchKeys: (keys: string[]) => Promise<unknown> }) => {
    captured.fetchKeys = o.fetchKeys
    return { current: {}, previous: null, viewOf: () => null, previousOf: () => null, view: () => null, status: () => 'idle', request: vi.fn(), requestKeys: vi.fn(), retry: vi.fn(), reset: vi.fn(), merge: vi.fn(), loading: false }
  },
}))

import CiStatsDashboard from '../CiStatsDashboard'
import type { CiStatsOptions } from '@/lib/ci-stats/options'

const VIEWER = { isAdmin: true, isSa: false, userId: 'u1', employeeId: 'e1', ownFiledIds: [] } as never
const TODAY = '2026-11-06'
const EARLIEST = '2026-04-29'
const ALL = `from=${EARLIEST}&to=${TODAY}&cmp=1`
const SHORT = `from=2026-10-30&to=${TODAY}&cmp=1`

function mount(initialSearch: string, allStart: string | null) {
  return render(<CiStatsDashboard initialNow={{} as never} shell={{} as never} deferred={new Promise(() => {})} initialSearch={initialSearch} options={{} as CiStatsOptions} targets={{} as never} assignableUsers={[]} viewer={VIEWER} today={TODAY} allStart={allStart} aiRatesHint={false} />)
}
async function popTo(search: string) {
  window.history.replaceState(null, '', `/?${search}`)
  await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')) })
}
const lastSearchOf = (call: number) => (action.mock.calls[call] as unknown as [string, string[]])[0]

beforeEach(() => { action.mockClear(); written.qs = []; captured.fetchKeys = null })

describe('CiStatsDashboard: cmp is not sent to the action when there is no earlier data', () => {
  it('a client load over the All range sends no cmp, while the URL keeps cmp=1', async () => {
    mount('', EARLIEST)
    await popTo(ALL)
    expect(new URLSearchParams(lastSearchOf(0)).has('cmp')).toBe(false)
    expect(new URLSearchParams(written.qs.at(-1)).get('cmp')).toBe('1')
  })

  it('the tiered sections fetch (fetchKeys) without cmp after such a load', async () => {
    mount('', EARLIEST)
    await popTo(ALL)
    action.mockClear()
    await captured.fetchKeys!(['kpis'])
    expect(new URLSearchParams(lastSearchOf(0)).has('cmp')).toBe(false)
  })

  it('the first fetchKeys of a page that opened on an All range sends no cmp either', async () => {
    mount(ALL, EARLIEST)
    await captured.fetchKeys!(['kpis'])
    expect(new URLSearchParams(lastSearchOf(0)).has('cmp')).toBe(false)
  })

  it('a range with earlier data still sends cmp=1', async () => {
    mount('', EARLIEST)
    await popTo(SHORT)
    expect(new URLSearchParams(lastSearchOf(0)).get('cmp')).toBe('1')
    action.mockClear()
    await captured.fetchKeys!(['kpis'])
    expect(new URLSearchParams(lastSearchOf(0)).get('cmp')).toBe('1')
  })

  it('with the earliest record unknown the behaviour is unchanged (cmp=1 over the same range)', async () => {
    mount('', null)
    await popTo(ALL)
    expect(new URLSearchParams(lastSearchOf(0)).get('cmp')).toBe('1')
  })
})
