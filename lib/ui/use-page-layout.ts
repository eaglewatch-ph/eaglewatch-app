'use client'

// The person's layout choice. The cookie is the truth, so the latest choice wins across tabs, and a page payload made before the choice (Back,
// a route the router kept) cannot undo it.
import { useCallback, useSyncExternalStore } from 'react'
import { layoutCookieWrite, readLayoutCookie, type PageLayout } from '@/lib/ui/page-layout'

/** Set only while the last write did not stick (cookies blocked), so the switch still works on this page load. */
let unsaved: PageLayout | null = null
const listeners = new Set<() => void>()

function savedChoice(): PageLayout | null {
  try {
    return readLayoutCookie(document.cookie)
  } catch {
    return null
  }
}

function choose(next: PageLayout) {
  try {
    document.cookie = layoutCookieWrite(next, window.location.protocol === 'https:')
    // A blocked cookie can be an assignment that silently does nothing: read it back.
    unsaved = savedChoice() === next ? null : next
  } catch {
    unsaved = next
  }
  listeners.forEach((tell) => tell())
}

function subscribe(tell: () => void) {
  listeners.add(tell)
  // Another tab may have chosen since.
  window.addEventListener('focus', tell)
  window.addEventListener('pageshow', tell)
  document.addEventListener('visibilitychange', tell)
  return () => {
    listeners.delete(tell)
    window.removeEventListener('focus', tell)
    window.removeEventListener('pageshow', tell)
    document.removeEventListener('visibilitychange', tell)
  }
}

/** `initial` is what the server drew, so hydration matches. */
export function usePageLayout(initial: PageLayout): [PageLayout, (next: PageLayout) => void] {
  const layout = useSyncExternalStore(subscribe, () => unsaved ?? savedChoice() ?? initial, () => initial)
  return [layout, useCallback(choose, [])]
}

export function __resetPageLayoutForTests() {
  unsaved = null
}
