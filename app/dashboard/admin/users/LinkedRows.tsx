'use client'

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useSafeRefresh, type SafeRefreshResult } from '@/lib/ui/safe-refresh'

// Accounts linked since the server rows on screen were read: their rows (and the tab / section counts) leave at once while the refresh runs
// behind. A new server snapshot is authoritative and clears the list, so an account it still holds as unlinked comes back.
type LinkedRows = {
  hidden: ReadonlySet<string>
  markLinked: (accountId: string) => void
  /** A repaint is owed with no row to hide (a link whose answer never arrived): run it if the page is left and reopened first. */
  markOwed: () => void
  /** Owned here, not by the row: the row that linked unmounts the moment it is marked. */
  refresh: () => Promise<SafeRefreshResult>
}

const Context = createContext<LinkedRows | null>(null)

// The same list outside React. Leaving the page before the repaint (Back in the middle of "Link one by one") keeps the router cache's
// copy of it, where the people just linked still wait: the link actions revalidate nothing (h21). Coming back shows that same snapshot.
// Only a click writes it, so it stays empty during server rendering.
let marked: { snapshot: number; ids: string[]; owed: boolean } = { snapshot: 0, ids: [], owed: false }
/** The list as it stands for this snapshot: what was marked against an older one no longer counts. */
const markedFor = (snapshot: number) => (marked.snapshot === snapshot ? marked : { snapshot, ids: [], owed: false })

/** The provider on screen now. A link can answer after its own provider is gone AND the page was reopened: that page is told, or it would never know. */
let onScreen: Pick<LinkedRows, 'markLinked' | 'markOwed' | 'refresh'> | null = null

/** A link answered with no page on screen (the reopened one still loading): the next to open re-reads, whatever its snapshot. Only a click sets it. */
let missed = false

/** null outside Manage Users (the employee profile's link button): the caller refreshes on its own. */
export const useLinkedRows = () => useContext(Context)

export function LinkedRowsProvider({ snapshot, children }: { snapshot: number; children: ReactNode }) {
  const [state, setState] = useState<{ snapshot: number; ids: string[] }>(() => ({ snapshot, ids: markedFor(snapshot).ids }))
  if (state.snapshot !== snapshot) setState({ snapshot, ids: [] })
  const safeRefresh = useSafeRefresh()
  // Read when a link answers, which may be after this component is gone.
  const latest = useRef(snapshot)
  useEffect(() => { latest.current = snapshot }, [snapshot])
  const mounted = useRef(false)
  const markLinked = useCallback((id: string) => {
    if (!mounted.current && onScreen) { onScreen.markLinked(id); void onScreen.refresh(); return }
    if (!mounted.current) missed = true
    const current = markedFor(latest.current)
    marked = { ...current, ids: [...current.ids, id] }
    setState((s) => (s.ids.includes(id) ? s : { ...s, ids: [...s.ids, id] }))
  }, [])
  const markOwed = useCallback(() => {
    if (!mounted.current && onScreen) { onScreen.markOwed(); void onScreen.refresh(); return }
    if (!mounted.current) missed = true
    marked = { ...markedFor(latest.current), owed: true }
  }, [])
  useEffect(() => {
    const self = { markLinked, markOwed, refresh: () => safeRefresh() }
    mounted.current = true
    onScreen = self
    return () => { mounted.current = false; if (onScreen === self) onScreen = null }
  }, [markLinked, markOwed, safeRefresh])
  // Restored from before, or a link missed: the server has not been re-read since those links (or that unanswered one), so do it now.
  const restored = useRef(state.ids.length > 0 || markedFor(snapshot).owed)
  useEffect(() => { if (restored.current || missed) { missed = false; void safeRefresh() } }, [safeRefresh])
  const hidden = useMemo(() => new Set(state.ids), [state.ids])
  // Gone and reopened: join the re-read the page on screen already started. Asking from here would hand a second one to the dashboard's settler.
  const value = useMemo<LinkedRows>(() => ({ hidden, markLinked, markOwed, refresh: () => (!mounted.current && onScreen ? onScreen.refresh() : safeRefresh()) }), [hidden, markLinked, markOwed, safeRefresh])
  return <Context.Provider value={value}>{children}</Context.Provider>
}
