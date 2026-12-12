// Tells a slot rendered inside a tabbed form whether its tab is currently
// showing.
//
// Why this exists: DetachmentForm keeps `activeTab` in client state and hides
// the inactive panels with CSS. A slot passed in from the server therefore has
// no way to know it is invisible — so a slot that loads data was loading it on
// every page view, for a tab most visits never open. Wrapping the panel in
// <TabActive active={...}> lets a client slot defer its own fetch until the
// user actually opens the tab.
//
// Default is `true` so a consumer used outside a provider behaves exactly as it
// did before — visible, and loading immediately.
'use client'

import { createContext, useContext, type ReactNode } from 'react'

const TabActiveContext = createContext(true)

export function TabActive({ active, children }: { active: boolean; children: ReactNode }) {
  return <TabActiveContext.Provider value={active}>{children}</TabActiveContext.Provider>
}

/** True when the enclosing tab panel is the one on screen. */
export function useTabActive(): boolean {
  return useContext(TabActiveContext)
}
