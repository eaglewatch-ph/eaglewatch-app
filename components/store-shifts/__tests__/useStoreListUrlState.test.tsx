import { describe, it, expect, beforeEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'
import { useStoreListUrlState } from '../useStoreListUrlState'
import { parseStoreFilters, applyStoreFilters, DEFAULT_STORE_FILTERS, STORE_FILTER_KEYS } from '@/lib/store-shifts/store-filters'

let url = ''
const navigations: string[] = []
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(url),
  usePathname: () => '/d',
  useRouter: () => ({ replace: (h: string) => { navigations.push(h) }, push: (h: string) => { navigations.push(h) } }),
}))

const CONFIG = { parse: parseStoreFilters, apply: applyStoreFilters, defaults: DEFAULT_STORE_FILTERS, filterKeys: STORE_FILTER_KEYS }

describe('useStoreListUrlState', () => {
  beforeEach(() => {
    url = ''
    navigations.length = 0
    __resetUrlParamsOptimistic()
    vi.spyOn(window.history, 'replaceState').mockImplementation((_s, _t, href) => { url = String(href).split('?')[1] ?? '' })
  })

  it('a ?from/?to navigation landing does NOT re-seed filters or wipe in-flight typing', async () => {
    url = 'sa=Cruz'
    const h = renderHook(() => useStoreListUrlState(CONFIG))
    await act(async () => { h.result.current.handleQChange('cel') }) // typing, not yet debounced
    url = 'sa=Cruz&from=2026-09-01&to=2026-09-30'
    await act(async () => { h.rerender() })
    expect(h.result.current.qInput).toBe('cel')
    expect(h.result.current.filters.sa).toBe('Cruz')
  })

  it('an ?asof navigation landing does NOT re-seed filters or wipe in-flight typing either', async () => {
    url = 'sa=Cruz'
    const h = renderHook(() => useStoreListUrlState(CONFIG))
    await act(async () => { h.result.current.handleQChange('cel') })
    url = 'sa=Cruz&asof=2026-09-15'
    await act(async () => { h.rerender() })
    expect(h.result.current.qInput).toBe('cel')
    expect(h.result.current.filters.sa).toBe('Cruz')
  })

  it('Back/Forward changing an owned key (hrs=10 → hrs=12) re-seeds', async () => {
    url = 'hrs=10&page=2'
    const h = renderHook(() => useStoreListUrlState(CONFIG))
    expect(h.result.current.filters.hours).toBe(10)
    expect(h.result.current.page).toBe(2)
    url = 'hrs=12'
    await act(async () => { h.rerender() })
    expect(h.result.current.filters.hours).toBe(12)
    expect(h.result.current.page).toBe(1)
  })

  it('a Back/Forward re-seed cancels a pending debounced search so it cannot overwrite the restored filters', async () => {
    vi.useFakeTimers()
    try {
      url = 'hrs=10'
      const h = renderHook(() => useStoreListUrlState(CONFIG))
      await act(async () => { h.result.current.handleQChange('stale') }) // debounce timer armed
      url = 'hrs=12' // Back/Forward restores different owned keys
      await act(async () => { h.rerender() })
      await act(async () => { vi.advanceTimersByTime(1000) })
      expect(h.result.current.filters.q).toBe('')
      expect(h.result.current.filters.hours).toBe(12)
      expect(h.result.current.qInput).toBe('')
      expect(window.history.replaceState).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a search debounce firing AFTER a date navigation landed keeps the new range in the URL', async () => {
    vi.useFakeTimers()
    try {
      url = ''
      const h = renderHook(() => useStoreListUrlState(CONFIG))
      await act(async () => { h.result.current.handleQChange('cel') }) // debounce armed with this render's writer
      url = 'from=2026-09-01&to=2026-09-30' // a fast date navigation lands before the timer
      await act(async () => { h.rerender() })
      await act(async () => { vi.advanceTimersByTime(1000) })
      expect(window.history.replaceState).toHaveBeenLastCalledWith(null, '', '/d?from=2026-09-01&to=2026-09-30&q=cel')
    } finally {
      vi.useRealTimers()
    }
  })

  it('a filter change writes shallow and resets the page in the same write', async () => {
    url = 'page=3'
    const h = renderHook(() => useStoreListUrlState(CONFIG))
    await act(async () => { h.result.current.updateFilters({ region: 'NCR' }) })
    expect(window.history.replaceState).toHaveBeenLastCalledWith(null, '', '/d?region=NCR')
    expect(navigations).toHaveLength(0)
    expect(h.result.current.page).toBe(1)
  })

  it('page size change returns to page 1', async () => {
    url = 'page=3'
    const h = renderHook(() => useStoreListUrlState(CONFIG))
    await act(async () => { h.result.current.setPageSize(25) })
    expect(h.result.current.pageSize).toBe(25)
    expect(h.result.current.page).toBe(1)
  })
})
