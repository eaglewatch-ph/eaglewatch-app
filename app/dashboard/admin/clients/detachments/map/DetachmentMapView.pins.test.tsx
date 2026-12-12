// DetachmentMapView × pin changes: the module cache of My-Sites rows must be
// invalidated (and the map refetched) when a pin changes, whether the view is
// mounted or not, and an older in-flight request must not repopulate it.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, act, cleanup } from '@testing-library/react'

const getDetachmentMapPins = vi.fn()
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
vi.mock('./workforce-actions', () => ({ getWorkforceLensPins: vi.fn(), getWorkforceHistoricalPins: vi.fn() }))
vi.mock('./experience-actions', () => ({ getExperienceLensPins: vi.fn() }))
vi.mock('./travel-grade-actions', () => ({ getTravelGradeLensPins: vi.fn() }))
vi.mock('./coverage-health-action', () => ({ refreshCoverageHealthAction: vi.fn() }))
vi.mock('./heat-actions', () => ({ loadHeatMetric: vi.fn() }))
vi.mock('./trouble-actions', () => ({ loadOpsTroubleEvents: vi.fn() }))
vi.mock('./DetachmentMap', () => ({ default: () => null }))
vi.mock('../DetachmentCommandDrawer', () => ({ default: () => null }))

import { DetachmentMapView } from './DetachmentMapView'
import { clearPinCache, getPinCache } from './pin-cache'
import { dispatchPinsChanged } from '@/lib/dashboard/pins-event'

const result = (n: number) => ({
  rows: [], terminatedCount: n, coverageComputedAt: null, driftingIds: [], dataGapIds: [],
})
const MINE = { my_sites: '1' }
const ALL = { status: 'operational' }

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })

function mount(filter: Record<string, string>) {
  searchParams = new URLSearchParams(filter)
  return render(<DetachmentMapView serializedFilter={filter} canEdit={false} />)
}

beforeEach(() => {
  clearPinCache()
  getDetachmentMapPins.mockReset()
})
afterEach(cleanup)

describe('DetachmentMapView — pin changes', () => {
  it('refetches a My-Sites map when a pin changes while mounted', async () => {
    getDetachmentMapPins.mockResolvedValue(result(1))
    mount(MINE)
    await flush()
    expect(getDetachmentMapPins).toHaveBeenCalledTimes(1)
    await act(async () => { dispatchPinsChanged({ id: 'a', pinned: false }) })
    await flush()
    expect(getDetachmentMapPins).toHaveBeenCalledTimes(2)
  })

  it('does not refetch a map that is not filtered by My Sites', async () => {
    getDetachmentMapPins.mockResolvedValue(result(1))
    mount(ALL)
    await flush()
    await act(async () => { dispatchPinsChanged({ id: 'a', pinned: false }) })
    await flush()
    expect(getDetachmentMapPins).toHaveBeenCalledTimes(1)
  })

  it('does not serve cached My-Sites rows after a pin changed while the view was unmounted', async () => {
    getDetachmentMapPins.mockResolvedValue(result(1))
    const first = mount(MINE)
    await flush()
    first.unmount() // Map → Table toggle; cache entry stays warm (within TTL)
    dispatchPinsChanged({ id: 'a', pinned: true }) // nobody listening
    mount(MINE)
    await flush()
    // a fresh cache hit would have skipped the fetch entirely
    expect(getDetachmentMapPins).toHaveBeenCalledTimes(2)
  })

  it('still serves a fresh cache hit when no pin changed (toggle back is instant)', async () => {
    getDetachmentMapPins.mockResolvedValue(result(1))
    const first = mount(MINE)
    await flush()
    first.unmount()
    mount(MINE)
    await flush()
    expect(getDetachmentMapPins).toHaveBeenCalledTimes(1)
  })

  it('keeps non-My-Sites cache entries across a pin change while unmounted', async () => {
    getDetachmentMapPins.mockResolvedValue(result(1))
    const first = mount(ALL)
    await flush()
    first.unmount()
    dispatchPinsChanged({ id: 'a', pinned: true })
    mount(ALL)
    await flush()
    expect(getDetachmentMapPins).toHaveBeenCalledTimes(1)
  })

  it('an older request that resolves after a pin change cannot repopulate the cache', async () => {
    const slow = deferred<ReturnType<typeof result>>()
    getDetachmentMapPins.mockReturnValueOnce(slow.promise)
    getDetachmentMapPins.mockResolvedValue(result(2))
    const first = mount(MINE)
    await flush() // request #1 in flight
    await act(async () => { dispatchPinsChanged({ id: 'a', pinned: false }) }) // invalidates + request #2
    await flush()
    expect(getDetachmentMapPins).toHaveBeenCalledTimes(2)
    first.unmount()
    // the pre-change response lands late; it must not be cached over request #2's
    await act(async () => { slow.resolve(result(999)) })
    expect(getPinCache(JSON.stringify(MINE))?.result.terminatedCount).toBe(2)
    mount(MINE)
    await flush()
    // request #2's fresh entry is served (no third fetch)
    expect(getDetachmentMapPins).toHaveBeenCalledTimes(2)
  })
})

// A re-geocode that rejected after writing the pin leaves a page refresh owed; whoever settles it (another action, the layout's settler) does not
// carry the drawer's onGeocoded. The host therefore reloads its own pins whenever the server page data (`pageData`) is replaced by a refresh.
describe('DetachmentMapView — server page refresh', () => {
  it('drops the cached pins and refetches when the page data is replaced (refresh settled by another caller)', async () => {
    getDetachmentMapPins.mockResolvedValue(result(1))
    const pageA = [{ id: 'a' }]
    searchParams = new URLSearchParams(ALL)
    const view = render(<DetachmentMapView serializedFilter={ALL} canEdit={false} pageData={pageA} />)
    await flush()
    expect(getDetachmentMapPins).toHaveBeenCalledTimes(1)
    view.rerender(<DetachmentMapView serializedFilter={ALL} canEdit={false} pageData={[{ id: 'a' }]} />)
    await flush()
    expect(getDetachmentMapPins).toHaveBeenCalledTimes(2)
  })

  it('does not refetch on a re-render that carries the same page data', async () => {
    getDetachmentMapPins.mockResolvedValue(result(1))
    const pageA = [{ id: 'a' }]
    searchParams = new URLSearchParams(ALL)
    const view = render(<DetachmentMapView serializedFilter={ALL} canEdit={false} pageData={pageA} />)
    await flush()
    view.rerender(<DetachmentMapView serializedFilter={{ ...ALL }} canEdit={false} pageData={pageA} />)
    await flush()
    expect(getDetachmentMapPins).toHaveBeenCalledTimes(1)
  })
})
