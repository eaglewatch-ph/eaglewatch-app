// @vitest-environment jsdom
// DetachmentMapView × pin changes, per lens. Under My Sites the Workforce /
// Experience / Travel lenses each load their own filtered set (they resolve the
// pinned ids server-side too), so a pin change must refetch THEM, not just the
// coverage rows — and an older response must not overwrite a newer one.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, act, cleanup, screen } from '@testing-library/react'

const getDetachmentMapPins = vi.fn()
const getWorkforceLensPins = vi.fn()
const getExperienceLensPins = vi.fn()
const getTravelGradeLensPins = vi.fn()
let searchParams = new URLSearchParams('my_sites=1')

vi.mock('next/navigation', () => ({
  useSearchParams: () => searchParams,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard/admin/clients/detachments',
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
vi.mock('@/components/shortcuts/ShortcutsContext', () => ({ useShortcutSection: () => {} }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-07' }))
vi.mock('@/lib/use-is-mobile', () => ({ useIsMobile: () => false }))
vi.mock('./map-actions', () => ({
  getDetachmentMapPins: (f: unknown) => getDetachmentMapPins(f),
  getDetachmentDrawerProps: vi.fn(),
}))
vi.mock('./workforce-actions', () => ({
  getWorkforceLensPins: (...a: unknown[]) => getWorkforceLensPins(...a),
  getWorkforceHistoricalPins: vi.fn(),
}))
vi.mock('./experience-actions', () => ({ getExperienceLensPins: (...a: unknown[]) => getExperienceLensPins(...a) }))
vi.mock('./travel-grade-actions', () => ({ getTravelGradeLensPins: (...a: unknown[]) => getTravelGradeLensPins(...a) }))
vi.mock('./coverage-health-action', () => ({ refreshCoverageHealthAction: vi.fn() }))
vi.mock('./heat-actions', () => ({ loadHeatMetric: vi.fn() }))
vi.mock('./trouble-actions', () => ({ loadOpsTroubleEvents: vi.fn() }))
vi.mock('./DetachmentMap', () => ({
  default: ({ pins }: { pins: { id: string }[] }) => (
    <ul>{pins.map((p) => <li key={p.id} data-testid="pin">{p.id}</li>)}</ul>
  ),
}))
vi.mock('../DetachmentCommandDrawer', () => ({ default: () => null }))

import { DetachmentMapView } from './DetachmentMapView'
import { clearPinCache } from './pin-cache'
import { LENS_STORAGE_KEY } from './lens-storage'
import { dispatchPinsChanged } from '@/lib/dashboard/pins-event'

const MINE = { my_sites: '1' }
const pin = (id: string) => ({ id, name: id, lat: 1, lng: 1 })
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })
const pinIds = () => screen.queryAllByTestId('pin').map((e) => e.textContent)
function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

/** What the server would answer for the user's CURRENT pins. */
let serverPins: string[]
const lensResult = () => ({
  pins: serverPins.map(pin),
  totalSites: serverPins.length,
  totals: { deployed: serverPins.length * 3, tempOut: 0, permOut: 0, rtb: 0 },
  legacyPermOutCount: 0, countsVersion: `v${serverPins.join('')}`, staleRtbTotal: 0, driftingIds: [],
})

function mount(lens: string) {
  localStorage.setItem(LENS_STORAGE_KEY, lens)
  searchParams = new URLSearchParams(MINE)
  return render(<DetachmentMapView serializedFilter={MINE} canEdit={false} />)
}

beforeEach(() => {
  clearPinCache()
  localStorage.clear()
  serverPins = ['a', 'b']
  getDetachmentMapPins.mockReset().mockResolvedValue({
    rows: [], terminatedCount: 0, coverageComputedAt: null, driftingIds: [], dataGapIds: [],
  })
  getWorkforceLensPins.mockReset().mockImplementation(async () => lensResult())
  getExperienceLensPins.mockReset().mockImplementation(async () => lensResult())
  getTravelGradeLensPins.mockReset().mockImplementation(async () => lensResult())
})
afterEach(cleanup)

describe('DetachmentMapView — a pin change refreshes the active lens', () => {
  it('workforce: a removed site leaves the markers and the totals', async () => {
    mount('workforce')
    await flush()
    expect(pinIds()).toEqual(['a', 'b'])
    expect(screen.getByTitle('Toggle Deployed').textContent).toContain('6')
    serverPins = ['b']
    await act(async () => { dispatchPinsChanged({ id: 'a', pinned: false }) })
    await flush()
    expect(getWorkforceLensPins).toHaveBeenCalledTimes(2)
    expect(pinIds()).toEqual(['b'])
    expect(screen.getByTitle('Toggle Deployed').textContent).toContain('3')
  })

  it('experience: a removed site leaves the markers and the "N of M" line', async () => {
    mount('experience')
    await flush()
    expect(pinIds()).toEqual(['a', 'b'])
    expect(screen.getByText('2 of 2 sites plotted')).toBeTruthy()
    serverPins = ['b']
    await act(async () => { dispatchPinsChanged({ id: 'a', pinned: false }) })
    await flush()
    expect(getExperienceLensPins).toHaveBeenCalledTimes(2)
    expect(pinIds()).toEqual(['b'])
    expect(screen.getByText('1 of 1 sites plotted')).toBeTruthy()
  })

  it('travel: a removed site leaves the markers and the "N of M" line', async () => {
    mount('travel')
    await flush()
    expect(pinIds()).toEqual(['a', 'b'])
    serverPins = ['b']
    await act(async () => { dispatchPinsChanged({ id: 'a', pinned: false }) })
    await flush()
    expect(getTravelGradeLensPins).toHaveBeenCalledTimes(2)
    expect(pinIds()).toEqual(['b'])
    expect(screen.getByText('1 of 1 sites plotted')).toBeTruthy()
  })

  it('a lens that is not active is not fetched by a pin change', async () => {
    mount('workforce')
    await flush()
    await act(async () => { dispatchPinsChanged({ id: 'a', pinned: false }) })
    await flush()
    expect(getExperienceLensPins).not.toHaveBeenCalled()
    expect(getTravelGradeLensPins).not.toHaveBeenCalled()
  })

  it('does not refetch a lens whose filter is not My Sites', async () => {
    localStorage.setItem(LENS_STORAGE_KEY, 'workforce')
    const all = { status: 'operational' }
    searchParams = new URLSearchParams(all)
    render(<DetachmentMapView serializedFilter={all} canEdit={false} />)
    await flush()
    await act(async () => { dispatchPinsChanged({ id: 'a', pinned: false }) })
    await flush()
    expect(getWorkforceLensPins).toHaveBeenCalledTimes(1)
  })

  it('a pre-change lens response that lands late cannot overwrite the refetched one', async () => {
    const slow = deferred<ReturnType<typeof lensResult>>()
    getWorkforceLensPins.mockReturnValueOnce(slow.promise)
    mount('workforce')
    await flush() // request #1 (pre-change truth: a, b) in flight
    serverPins = ['b']
    await act(async () => { dispatchPinsChanged({ id: 'a', pinned: false }) })
    await flush() // request #2 → ['b']
    expect(pinIds()).toEqual(['b'])
    await act(async () => { slow.resolve({ ...lensResult(), pins: ['a', 'b'].map(pin) }) })
    expect(pinIds()).toEqual(['b'])
  })
})
