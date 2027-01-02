'use client'

// The Territories filters as client-only URL state (h22): the server loads every store whatever they say, so they are read
// from the URL here and written SHALLOW. The search box filters as you type and writes the URL after a pause. `?sa=` (the
// SA a Dashboard link opens) is read and dropped here too; a filter choice closes the open SA, so it drops `sa` as well.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { TerritoryClientConfig } from '@/lib/sa-territories/clients'
import { SA_PARAM } from '@/lib/sa-territories/sa-param'
import { groupOptions, regionOptions } from '@/lib/sa-territories/region'
import { DEFAULT_LIST_FILTERS, joinStores, listBrands, parseListFilters, writeListFilters, type TerritoryListFilters } from '@/lib/sa-territories/store-list'
import type { ClassifiedStore, TerritoryRollup } from '@/lib/sa-territories/types'
import { useUrlParams } from '@/lib/use-url-params'

const SEARCH_DEBOUNCE_MS = 350

export function useListFilters(client: TerritoryClientConfig, stores: readonly ClassifiedStore[], rollup: TerritoryRollup | null) {
  const { readParams, writeParams } = useUrlParams()
  // Once the roll-up is there, the stores only it knows count too (the PDF builds its options the same way).
  const joined = useMemo(() => joinStores(stores, rollup), [stores, rollup])
  const regions = useMemo(() => regionOptions(joined, client.regionGroup), [joined, client.regionGroup])
  const groups = useMemo(() => groupOptions(joined), [joined])
  const brands = useMemo(() => (rollup?.ok ? listBrands(rollup.stores) : null), [rollup])
  const params = readParams()
  const parsed = parseListFilters(params, client, { regions, groups, brands })

  const [q, setQ] = useState(parsed.q)
  // The URL's q when it changes by something other than typing here (Back, Forward, a link).
  const wroteQ = useRef(parsed.q)
  useEffect(() => {
    if (parsed.q === wroteQ.current) return
    wroteQ.current = parsed.q
    setQ(parsed.q)
  }, [parsed.q])

  const filtersKey = JSON.stringify({ ...parsed, q })
  // A stable object per distinct choice, so the memos that filter on it do not re-run every render.
  const filters = useMemo<TerritoryListFilters>(() => JSON.parse(filtersKey) as TerritoryListFilters, [filtersKey])

  // Next hands a shallow write to useSearchParams a moment later; readParams already knows it, so render again at once
  // (a tick box would otherwise jump back to its old state first).
  const [, rerender] = useReducer((n: number) => n + 1, 0)
  const write = useCallback(
    (next: TerritoryListFilters, dropSaToo = false) => {
      wroteQ.current = next.q
      writeParams(
        (sp) => {
          writeListFilters(sp, next, client)
          if (dropSaToo) sp.delete(SA_PARAM)
        },
        { shallow: true },
      )
      rerender()
    },
    [writeParams, client],
  )
  // The timer must call the latest writer, or it would build on the URL of the keystroke's render.
  const latest = useRef({ write, filters })
  latest.current = { write, filters }
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancel = () => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
  }
  useEffect(() => cancel, [])

  const update = (patch: Partial<TerritoryListFilters>) => {
    cancel()
    write({ ...latest.current.filters, ...patch }, true)
  }
  const search = (value: string) => {
    setQ(value)
    cancel()
    timer.current = setTimeout(() => {
      timer.current = null
      latest.current.write(latest.current.filters)
    }, SEARCH_DEBOUNCE_MS)
  }
  const clear = () => {
    setQ('')
    update(DEFAULT_LIST_FILTERS)
  }

  const dropSa = () => {
    if (!readParams().has(SA_PARAM)) return
    writeParams((sp) => sp.delete(SA_PARAM), { shallow: true })
    rerender()
  }

  const query = new URLSearchParams()
  writeListFilters(query, filters, client)

  return { filters, regions, groups, brands, update, search, clear, query: query.toString(), from: params.get('from'), to: params.get('to'), sa: params.get(SA_PARAM), dropSa }
}
