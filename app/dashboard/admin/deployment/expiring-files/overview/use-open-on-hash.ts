// app/dashboard/admin/deployment/expiring-files/overview/use-open-on-hash.ts
//
// Shared by the Overview's folded cards (ImportHealthGroup, a collapsible SectionCard): a native <details> / a closed body does not open for a
// hash that targets an element inside or around it, so the card does it itself: on load, on `hashchange`, and on a click on any in-page link
// to one of its ids (the same hash clicked twice fires no `hashchange`). It opens, then scrolls the target into view.
'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { hashTargetIn } from './hash-target'

/** Owns the open state of a folded card. `ids` = every anchor that must open it (empty = never opens from a hash). Returns [open, setOpen]. */
export function useOpenOnHash(ids: readonly string[], initialOpen = false): [boolean, (next: boolean | ((o: boolean) => boolean)) => void] {
  // A stable key: the array is a new object whenever the server re-renders, which must not re-run the hash handling.
  const key = ids.join(',')
  const [open, setOpen] = useState(initialOpen)
  // Bumped on every reveal so the scroll effect also runs when the card is already open.
  const [revealTick, setRevealTick] = useState(0)
  const pending = useRef<string | null>(null)

  const reveal = useCallback((id: string) => {
    pending.current = id
    setOpen(true)
    setRevealTick((t) => t + 1)
  }, [])

  // Hash on load and on change. Opening is a post-hydration step: the server render cannot know the hash.
  useEffect(() => {
    if (!key) return
    const check = () => {
      const id = hashTargetIn(window.location.hash, key.split(','))
      if (id) reveal(id)
    }
    check()
    window.addEventListener('hashchange', check)
    return () => window.removeEventListener('hashchange', check)
  }, [key, reveal])

  // A click on an in-page link (jump-nav chip, banner, cross-link) whose hash is already the current one fires no hashchange.
  useEffect(() => {
    if (!key) return
    const onClick = (e: MouseEvent) => {
      // Only a plain left click navigates this tab: a modifier / middle click or a target=_blank link opens elsewhere and must not unfold this one.
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
      const a = (e.target as Element | null)?.closest?.('a[href*="#"]')
      if (!a || (a.getAttribute('target') ?? '_self') !== '_self') return
      const href = a.getAttribute('href') ?? ''
      const id = hashTargetIn(href.slice(href.indexOf('#')), key.split(','))
      if (id) reveal(id)
    }
    document.addEventListener('click', onClick)
    return () => document.removeEventListener('click', onClick)
  }, [key, reveal])

  useEffect(() => {
    const id = pending.current
    if (!open || !id) return
    pending.current = null
    document.getElementById(id)?.scrollIntoView({ block: 'start' })
  }, [open, revealTick])

  return [open, setOpen]
}
