'use client'
// Store-list URL state shared by the McDo and PS Dashboards: filters + a
// debounced search box + page/pageSize. The list renders off LOCAL state; the
// URL is a mirror written SHALLOW through useUrlParams (no server round-trip —
// the server never reads these keys; lint:shallow-params KNOWN_ROUTES pins it).
//
// Reconciliation compares ONLY the keys this list owns (filter keys + `page`):
// a ?from/?to/?asof/?as navigation owned by the date bars / SA picker never re-seeds
// the filters or wipes in-flight typing; Back/Forward that changes an owned key
// still does. While a server-read navigation is pending, useUrlParams upgrades
// these shallow writes to navigations so Next does not discard it.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useUrlParams } from '@/lib/use-url-params'
import { DEFAULT_PAGE_SIZE } from '@/components/tables/TablePagination'
import { ownedSubset, parsePageParam, writePageParam, STORE_LIST_PAGE_KEY } from '@/lib/store-shifts/list-url-state'

export interface StoreListUrlConfig<F extends { q: string }> {
  parse: (sp: URLSearchParams) => F
  apply: (sp: URLSearchParams, f: F) => void
  defaults: F
  /** URL keys `apply` can write (STORE_FILTER_KEYS / PS_STORE_FILTER_KEYS). `page` is added here. */
  filterKeys: readonly string[]
}

const SEARCH_DEBOUNCE_MS = 350

export function useStoreListUrlState<F extends { q: string }>(config: StoreListUrlConfig<F>) {
  const { parse, apply, defaults, filterKeys } = config
  const ownedKeys = useMemo(() => [...filterKeys, STORE_LIST_PAGE_KEY], [filterKeys])
  const { readParams, writeParams } = useUrlParams()

  const [filters, setFilters] = useState<F>(() => parse(readParams()))
  const [page, setPage] = useState<number>(() => parsePageParam(readParams(), STORE_LIST_PAGE_KEY))
  const [pageSize, setPageSizeState] = useState<number>(DEFAULT_PAGE_SIZE)
  const [qInput, setQInput] = useState(filters.q)

  // What we last wrote for OUR keys — our own write echoing back is a no-op.
  const lastOwnedRef = useRef(ownedSubset(readParams(), ownedKeys))
  // Latest committed values, readable from a stale closure (the debounce timer).
  const filtersRef = useRef(filters)
  filtersRef.current = filters
  const pageRef = useRef(page)
  pageRef.current = page
  const qDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (qDebounceRef.current) clearTimeout(qDebounceRef.current) }, [])

  useEffect(() => {
    const sp = readParams()
    const owned = ownedSubset(sp, ownedKeys)
    if (owned === lastOwnedRef.current) return
    lastOwnedRef.current = owned
    // A pending debounced search would fire after this and overwrite the restored filters.
    if (qDebounceRef.current) { clearTimeout(qDebounceRef.current); qDebounceRef.current = null }
    const parsed = parse(sp)
    setFilters(parsed)
    setQInput(parsed.q)
    setPage(parsePageParam(sp, STORE_LIST_PAGE_KEY))
  }, [readParams, ownedKeys, parse])

  // Side effects live in the callback body, never inside a setState updater
  // (StrictMode double-invokes updaters).
  const updateFilters = useCallback((patch: Partial<F>) => {
    const next = { ...filtersRef.current, ...patch }
    filtersRef.current = next
    pageRef.current = 1
    writeParams((sp) => {
      apply(sp, next)
      sp.delete(STORE_LIST_PAGE_KEY) // a filter change always returns to page 1, in the same write
      lastOwnedRef.current = ownedSubset(sp, ownedKeys)
    }, { shallow: true })
    setFilters(next)
    setPage(1)
  }, [writeParams, apply, ownedKeys])

  // The search debounce must call the LATEST writer: one captured at keystroke time builds on that render's URL, so if a
  // fast ?from/?to navigation lands (and clears useUrlParams' optimistic copy) before the timer, it would write the old
  // range back into the address bar while the chart shows the new one.
  const updateFiltersRef = useRef(updateFilters)
  updateFiltersRef.current = updateFilters

  const updatePage = useCallback((n: number) => {
    pageRef.current = n
    writeParams((sp) => {
      writePageParam(sp, STORE_LIST_PAGE_KEY, n)
      lastOwnedRef.current = ownedSubset(sp, ownedKeys)
    }, { shallow: true })
    setPage(n)
  }, [writeParams, ownedKeys])

  const setPageSize = useCallback((n: number) => {
    setPageSizeState(n)
    if (pageRef.current !== 1) updatePage(1)
  }, [updatePage])

  const cancelPendingSearch = useCallback(() => {
    if (qDebounceRef.current) { clearTimeout(qDebounceRef.current); qDebounceRef.current = null }
  }, [])

  const handleQChange = useCallback((value: string) => {
    setQInput(value)
    if (qDebounceRef.current) clearTimeout(qDebounceRef.current)
    qDebounceRef.current = setTimeout(() => {
      qDebounceRef.current = null
      updateFiltersRef.current({ q: value } as Partial<F>)
    }, SEARCH_DEBOUNCE_MS)
  }, [])

  const clearFilters = useCallback(() => {
    cancelPendingSearch()
    setQInput('')
    updateFilters(defaults)
  }, [cancelPendingSearch, updateFilters, defaults])

  return { filters, qInput, setQInput, handleQChange, updateFilters, clearFilters, cancelPendingSearch, page, updatePage, pageSize, setPageSize }
}
