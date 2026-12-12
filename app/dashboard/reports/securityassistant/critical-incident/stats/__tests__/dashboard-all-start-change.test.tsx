/** @vitest-environment jsdom */
// The All chip's start is client-specific (page.tsx passes allStart per client), and the dashboard is not keyed on
// it. After a client switch the same mounted dashboard gets a new allStart: the cmp decision for every later
// action call must use THAT allStart, and a compare that just became eligible must fetch its compare keys with cmp
// (the server's deferred merge cannot be relied on: it is skipped once view/split are in the URL). Real tiered store.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, act } from '@testing-library/react'

const action = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => ({ ok: true, data: { current: {}, previous: null } })))
vi.mock('../actions', () => ({ getCiStatsAction: action, getCiStatsNowAction: vi.fn(async (..._a: unknown[]) => ({ error: 'stub' })) }))
vi.mock('@/components/uir-stats/useCiSaRates', () => ({ useCiSaRates: () => ({ status: 'off' }) }))
vi.mock('@/lib/use-url-params', () => ({
  useUrlParams: () => ({ writeParams: (fn: (q: URLSearchParams) => void) => { const q = new URLSearchParams(window.location.search); fn(q); window.history.replaceState(null, '', `/?${q.toString()}`) } }),
}))

import CiStatsDashboard from '../CiStatsDashboard'
import type { CiStatsOptions } from '@/lib/ci-stats/options'

const VIEWER = { isAdmin: true, isSa: false, userId: 'u1', employeeId: 'e1', ownFiledIds: [] } as never
const TODAY = '2026-11-06'
const CLIENT_A_START = '2026-04-29' // from-1 is before it: nothing to compare against
const CLIENT_B_START = '2026-01-01' // an earlier first incident: the window before 2026-04-29 has data
const RANGE = `from=${CLIENT_A_START}&to=${TODAY}&cmp=1&view=x`

function ui(allStart: string | null) {
  return <CiStatsDashboard initialNow={{} as never} shell={{} as never} deferred={new Promise(() => {})} initialSearch={RANGE} options={{} as CiStatsOptions} targets={{} as never} assignableUsers={[]} viewer={VIEWER} today={TODAY} allStart={allStart} aiRatesHint={false} />
}
const searchOf = (i: number) => new URLSearchParams((action.mock.calls[i] as unknown as [string, string[]])[0])
const keysOf = (i: number) => (action.mock.calls[i] as unknown as [string, string[]])[1]

beforeEach(() => { action.mockClear(); window.history.replaceState(null, '', `/?${RANGE}`) })

describe('CiStatsDashboard: allStart changes under a mounted dashboard (client switch)', () => {
  it('a compare that becomes eligible fetches its compare keys WITH cmp', async () => {
    const { rerender } = render(ui(CLIENT_A_START))
    expect(action).not.toHaveBeenCalled()
    rerender(ui(CLIENT_B_START))
    await vi.waitFor(() => expect(action).toHaveBeenCalled(), { timeout: 2000 })
    expect(searchOf(0).get('cmp')).toBe('1')
    expect(keysOf(0)).toEqual(expect.arrayContaining(['kpis', 'guard_days', 'type_totals']))
  })

  it('a compare that becomes ineligible stops sending cmp', async () => {
    const { rerender } = render(ui(CLIENT_B_START))
    rerender(ui(CLIENT_A_START))
    await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')) })
    expect(searchOf(0).has('cmp')).toBe(false)
  })
})
