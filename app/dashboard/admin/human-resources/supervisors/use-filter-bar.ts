'use client'

// What the three filter bars of this page share: the controls' picks, the debounced search and the URL they write.
import { useSearchParams } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { useUrlDraft } from '@/lib/use-url-draft'
import { subscribeUrlWrites, useUrlParams } from '@/lib/use-url-params'

type Query = Pick<URLSearchParams, 'get'>

export function useFilterBar<F extends { q: string } & Record<string, string>>({ view, filtersIn, onAdopt }: {
  view: string
  /** The bar's filters as a URL spells them; '' = off. */
  filtersIn: (sp: Query) => F
  /** For state the bar keeps beside its picks. */
  onAdopt?: () => void
}) {
  const sp = useSearchParams()
  const { readParams, writeParams } = useUrlParams()
  // `view` and `tab` too: a write that moves elsewhere must drop a search still waiting.
  const keyOf = (from: Query) => JSON.stringify([from.get('view'), from.get('tab'), ...Object.values(filtersIn(from))])
  const urlFilters = filtersIn(sp)
  const [picks, setPicks] = useState(urlFilters)
  const url = sp.toString()
  const sent = useRef(keyOf(sp)) // the filters this bar last wrote or took from the URL

  function push(next: F) {
    writeParams((params) => {
      params.set('view', view)
      for (const [k, v] of Object.entries(next)) {
        if (v.trim()) params.set(k, v.trim()); else params.delete(k)
      }
      params.delete('page') // any filter change resets to page 1
      sent.current = keyOf(params)
    }, { push: true })
  }

  // The shared draft hook, so an export can write a search still inside the debounce.
  const search = useUrlDraft(urlFilters.q, (q) => push({ ...picks, q }), { debounceMs: 400 })

  // Puts the controls on `from` and drops a search still waiting.
  function adopt(from: Query) {
    const next = filtersIn(from)
    sent.current = keyOf(from)
    search.markCommitted(next.q)
    search.setDraft(next.q)
    setPicks(next)
    onAdopt?.()
  }

  const adoptRef = useRef(adopt)
  adoptRef.current = adopt
  const keyRef = useRef(keyOf)
  keyRef.current = keyOf

  // Back / Forward drops a waiting search even when the filters stay the same; a link fires no popstate.
  useEffect(() => {
    const onPopState = () => adoptRef.current(new URLSearchParams(window.location.search))
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  // Another control's write (Clear filters, a view link) is followed at once: its navigation takes seconds to land, and
  // a pick made before that would write the old filters back. This bar's own write has already set `sent`.
  useEffect(() => subscribeUrlWrites((next) => {
    if (keyRef.current(next) !== sent.current) adoptRef.current(next)
  }), [])

  // Follow an outside change (a link). Where the URL is heading is this URL, or a newer write still loading: while it
  // carries the filters this bar sent, its own write or a direction or page link landed, so newer typing and picks stay.
  useEffect(() => {
    if (keyOf(readParams()) !== sent.current) adopt(sp)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- URL changes only: a fresh pick must not be reverted before it lands
  }, [url])

  function change(update: Partial<F>) {
    const next: F = { ...picks, q: search.draft, ...update }
    setPicks(next)
    search.setDraft(next.q)
    search.markCommitted(next.q) // this write carries the typed search too
    push(next)
  }

  return { picks, search, change }
}
