'use client'

import { createContext, useContext } from 'react'
import type { NavBadgeCounts } from '@/lib/nav/nav-badges'

/**
 * Carries the sidebar's badge counts as an UNRESOLVED promise.
 *
 * React 19 lets a Server Component hand a promise across the RSC boundary; the
 * badges then `use()` it inside their own <Suspense>. That is what keeps the
 * nav itself off the counts' critical path — the sidebar's markup flushes with
 * the first byte and each pill fills in when the wave resolves, instead of the
 * whole shell blocking on eleven queries it never needed to render a link.
 *
 * Null when no badges apply (signed-out / no profile) — <NavBadge> then simply
 * renders nothing.
 */
const NavBadgeContext = createContext<Promise<NavBadgeCounts> | null>(null)

export function NavBadgeProvider({
  promise,
  children,
}: {
  promise: Promise<NavBadgeCounts> | null
  children: React.ReactNode
}) {
  return <NavBadgeContext.Provider value={promise}>{children}</NavBadgeContext.Provider>
}

export function useNavBadgePromise(): Promise<NavBadgeCounts> | null {
  return useContext(NavBadgeContext)
}
