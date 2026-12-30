'use client'

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'
import { useSafeRefresh, type SafeRefreshResult } from '@/lib/ui/safe-refresh'

// Accounts linked since the server rows on screen were read: their rows (and the tab / section counts) leave at once while the refresh runs
// behind. A new server snapshot is authoritative and clears the list, so an account it still holds as unlinked comes back.
type LinkedRows = {
  hidden: ReadonlySet<string>
  markLinked: (accountId: string) => void
  /** Owned here, not by the row: the row that linked unmounts the moment it is marked. */
  refresh: () => Promise<SafeRefreshResult>
}

const Context = createContext<LinkedRows | null>(null)

/** null outside Manage Users (the employee profile's link button): the caller refreshes on its own. */
export const useLinkedRows = () => useContext(Context)

export function LinkedRowsProvider({ snapshot, children }: { snapshot: number; children: ReactNode }) {
  const [state, setState] = useState<{ snapshot: number; ids: string[] }>({ snapshot, ids: [] })
  if (state.snapshot !== snapshot) setState({ snapshot, ids: [] })
  const safeRefresh = useSafeRefresh()
  const markLinked = useCallback((id: string) => setState((s) => ({ ...s, ids: [...s.ids, id] })), [])
  const hidden = useMemo(() => new Set(state.ids), [state.ids])
  const value = useMemo<LinkedRows>(() => ({ hidden, markLinked, refresh: () => safeRefresh() }), [hidden, markLinked, safeRefresh])
  return <Context.Provider value={value}>{children}</Context.Provider>
}
