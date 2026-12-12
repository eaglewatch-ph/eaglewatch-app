'use client'
import { createContext, useContext } from 'react'
import type { QuickFileContextValue } from './types'

export const QuickFileContext = createContext<QuickFileContextValue | null>(null)

export function useQuickFile(): QuickFileContextValue {
  const ctx = useContext(QuickFileContext)
  if (!ctx) {
    throw new Error('useQuickFile must be used within <QuickFileProvider>')
  }
  return ctx
}
