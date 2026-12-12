'use client'
import { useEffect, useRef, useState, useTransition } from 'react'
import { Loader2, Search } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { useUrlParams } from '@/lib/use-url-params'
import { FILTERS_CLEARED_EVENT } from './SettingsResultBar'

/** Name / description search. The text is read by the server, so it writes `q` by navigation, a moment after typing stops. */
export function SettingsSearch({ current }: { current: string }) {
  const { writeParams } = useUrlParams()
  const [isPending, startTransition] = useTransition()
  const [text, setText] = useState(current)
  const lastWritten = useRef(current)
  // Values written since the last one that landed, so a late intermediate landing is not mistaken for Back / Clear filters.
  const inFlight = useRef(new Set<string>())

  // Follow the URL only when it changes underneath us (Clear filters, Back), never to an echo of our own typing.
  useEffect(() => {
    if (current === lastWritten.current) { inFlight.current.clear(); return }
    if (inFlight.current.has(current)) return
    inFlight.current.clear()
    lastWritten.current = current
    setText(current)
  }, [current])

  // Clear filters: empty the box now. Emptying the text drops a debounced write not yet sent; values already sent stay in
  // inFlight, so one that lands late is not copied back into the box before the cleared URL arrives.
  useEffect(() => {
    function onCleared() { lastWritten.current = ''; setText('') }
    window.addEventListener(FILTERS_CLEARED_EVENT, onCleared)
    return () => window.removeEventListener(FILTERS_CLEARED_EVENT, onCleared)
  }, [])

  useEffect(() => {
    const next = text.trim()
    if (next === lastWritten.current) return
    const t = setTimeout(() => {
      lastWritten.current = next
      inFlight.current.add(next)
      startTransition(() => writeParams((params) => {
        if (next) params.set('q', next)
        else params.delete('q')
      }))
    }, 350)
    return () => clearTimeout(t)
  }, [text, writeParams])

  return (
    <div className="flex flex-col gap-1.5" aria-busy={isPending}>
      <label htmlFor="notification-search" className="text-xs font-medium text-muted-foreground">Search</label>
      <div className="relative max-w-md">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <Input
          id="notification-search"
          type="search"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Search by name or description"
          autoComplete="off"
          className="min-h-[44px] pl-9 text-base md:min-h-0 md:text-sm"
        />
        {isPending && <Loader2 className="absolute right-3 top-1/2 size-4 -translate-y-1/2 animate-spin text-muted-foreground" aria-hidden="true" />}
      </div>
    </div>
  )
}
