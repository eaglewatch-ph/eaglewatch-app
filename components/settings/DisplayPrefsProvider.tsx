// components/settings/DisplayPrefsProvider.tsx
'use client'

import { createContext, useContext } from 'react'
import type { TableDensity } from '@/lib/settings/display-prefs'

type DisplayPrefsContextValue = { tableDensity: TableDensity }

const DisplayPrefsContext = createContext<DisplayPrefsContextValue>({
  tableDensity: 'comfortable',
})

export function DisplayPrefsProvider({
  tableDensity,
  children,
}: {
  tableDensity: TableDensity
  children: React.ReactNode
}) {
  return (
    <DisplayPrefsContext.Provider value={{ tableDensity }}>
      {children}
    </DisplayPrefsContext.Provider>
  )
}

export function useDisplayPrefs(): DisplayPrefsContextValue {
  return useContext(DisplayPrefsContext)
}
