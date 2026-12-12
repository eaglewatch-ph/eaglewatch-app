/** @vitest-environment jsdom */
// Tier 2 (the deferred payload) merges only for the search it was issued under. `initialSearch` is the page's full
// query (it carries view/split); load() records the filters-only serialization. Both must compare in the same form,
// or a URL holding ?view=/?split= drops every deferred payload that arrives after a filter change.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, act } from '@testing-library/react'

const merge = vi.hoisted(() => vi.fn())
vi.mock('../actions', () => ({
  getCiStatsAction: vi.fn(async (..._a: unknown[]) => ({ ok: true, data: { current: {}, previous: null } })),
  getCiStatsNowAction: vi.fn(async (..._a: unknown[]) => ({ error: 'stub' })),
}))
vi.mock('@/components/uir-stats/useCiSaRates', () => ({ useCiSaRates: () => ({ status: 'off' }) }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: () => {} }) }))
vi.mock('@/lib/stats/tiered-store', () => ({
  useTieredStats: () => ({ current: {}, previous: null, viewOf: () => null, previousOf: () => null, view: () => null, status: () => 'idle', request: vi.fn(), requestKeys: vi.fn(), retry: vi.fn(), reset: vi.fn(), merge, loading: false }),
}))

import CiStatsDashboard from '../CiStatsDashboard'
import type { CiStatsOptions } from '@/lib/ci-stats/options'

const VIEWER = { isAdmin: true, isSa: false, userId: 'u1', employeeId: 'e1', ownFiledIds: [] } as never
const TODAY = '2026-11-06'
const PAYLOAD = { current: { marker: 1 }, previous: null }
const FILTER = 'from=2026-10-01&to=2026-10-31'

function el(initialSearch: string, deferred: Promise<unknown>) {
  return <CiStatsDashboard initialNow={{} as never} shell={{} as never} deferred={deferred as never} initialSearch={initialSearch} options={{} as CiStatsOptions} targets={{} as never} assignableUsers={[]} viewer={VIEWER} today={TODAY} allStart={null} aiRatesHint={false} />
}
async function popTo(search: string) {
  window.history.replaceState(null, '', `/?${search}`)
  await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')) })
}
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })

beforeEach(() => { merge.mockClear() })

describe('CiStatsDashboard: deferred tier-2 merge with view/split in the URL', () => {
  it('merges on first load when the URL carries view and split', async () => {
    render(el('view=trend&split=week', Promise.resolve({ ok: true, data: PAYLOAD })))
    await flush()
    expect(merge).toHaveBeenCalledTimes(1)
  })

  it('merges the payload of the page that follows a filter change (its search carries view and split)', async () => {
    const view = render(el('view=trend&split=week', new Promise(() => {})))
    await popTo(`${FILTER}&view=trend&split=week`)
    // The server render for the new filters arrives with the full query and its own deferred payload.
    view.rerender(el(`${FILTER}&view=trend&split=week`, Promise.resolve({ ok: true, data: PAYLOAD })))
    await flush()
    expect(merge).toHaveBeenCalledTimes(1)
    expect(merge).toHaveBeenCalledWith({ ok: true, data: PAYLOAD })
  })

  it('still drops a payload issued for filters the viewer has since left', async () => {
    let resolve!: (v: unknown) => void
    const late = new Promise((r) => { resolve = r })
    render(el('view=trend&split=week', late))
    await popTo(`${FILTER}&view=trend&split=week`)
    resolve({ ok: true, data: PAYLOAD })
    await flush()
    expect(merge).not.toHaveBeenCalled()
  })
})
