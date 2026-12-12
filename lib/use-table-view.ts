'use client'

// Shared "Cards vs Table" view-mode hook for list surfaces.
//
// SSR-safe: initial value is always 'table' so server and first client render
// match (no hydration mismatch). After mount we honor a saved preference,
// otherwise default to cards on phones (≤767px). The choice is persisted per
// `storageKey` so each surface remembers independently.
import { useState, useEffect, useCallback } from 'react'
import { useIsMobile } from '@/lib/use-is-mobile'

export type TableView = 'cards' | 'table'

export function useTableView(storageKey: string): [TableView, (v: TableView) => void] {
  const [view, setView] = useState<TableView>('table')

  useEffect(() => {
    try {
      const saved = localStorage.getItem(storageKey)
      if (saved === 'cards' || saved === 'table') {
        setView(saved)
        return
      }
    } catch {
      /* localStorage unavailable — fall through to the viewport default */
    }
    if (typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches) {
      setView('cards')
    }
  }, [storageKey])

  const change = useCallback((v: TableView) => {
    setView(v)
    try {
      localStorage.setItem(storageKey, v)
    } catch {
      /* ignore persistence failures (private mode, quota) */
    }
  }, [storageKey])

  return [view, change]
}

/**
 * Guard Movement lists (Out Guards, New Guards, Records): phones ALWAYS get cards, whatever was saved.
 * `useTableView` would honor a saved 'table' on a phone; here the phone view is derived, never stored, so
 * visiting on a phone cannot flip the office's saved Table preference (and the toggle is hidden on phones).
 * `setView` is `useTableView`'s setter (desktop only in practice).
 */
export function useListView(storageKey: string): { view: TableView; setView: (v: TableView) => void; isPhone: boolean } {
  const [saved, setView] = useTableView(storageKey)
  const isPhone = useIsMobile()
  return { view: isPhone ? 'cards' : saved, setView, isPhone }
}
