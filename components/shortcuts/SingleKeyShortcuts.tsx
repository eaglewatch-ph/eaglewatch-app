'use client'

// components/shortcuts/SingleKeyShortcuts.tsx
//
// The "Single-key shortcuts" preference (WCAG 2.1.4 Character Key Shortcuts):
// when off, every bare-character shortcut (j k a f c x / [ ] ? F H …) does
// nothing, so a stray keypress can't approve a queue row. Arrows, Enter, Esc
// and modifier chords are not character keys and keep working.
//
// Kept apart from ShortcutsContext on purpose: several surfaces' tests mock
// that module down to `useShortcutSection`, and a hook added there would be
// undefined in them. This one has no such coupling.
//
// Mounted once in app/dashboard/layout.tsx, ABOVE ShortcutsProvider (whose `?`
// key and help screen read it). The server value seeds the state, so the first
// client render matches the server's.

import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { saveSingleKeyShortcuts } from '@/lib/settings/single-key-shortcuts-actions'

type Ctx = { enabled: boolean; setEnabled: (next: boolean) => void }

const SingleKeyCtx = createContext<Ctx | null>(null)
const NOOP = () => {}

interface ProviderProps {
  initialEnabled: boolean
  /** The profile id this switch belongs to; every save names it, and the server refuses a mismatch. */
  ownerId: string
  /** False while viewing as someone else (and when signed out): the switch still
   *  flips in this session, but nothing is saved to the person's row. */
  persist: boolean
  children: React.ReactNode
}

export function SingleKeyShortcutsProvider({ initialEnabled, ownerId, persist, children }: ProviderProps) {
  const [enabled, setEnabledState] = useState(initialEnabled)
  // The last value the server CONFIRMED saving — the only safe rollback target.
  // (Rolling back to the previous on-screen value could restore one that was
  // itself never saved: off → on → off with both saves failing.)
  const confirmed = useRef(initialEnabled)
  // Latest request wins: a slow earlier failure must not roll back a later change.
  const latest = useRef(0)
  // ownerId is captured here: safe because the layout keys this provider by user, so an
  // identity change remounts it, and the server refuses a mismatched ownerId.
  const ref = useRef({ persist, ownerId })
  ref.current = { persist, ownerId }

  const setEnabled = useCallback((next: boolean) => {
    const id = ++latest.current
    setEnabledState(next)
    // Not persisting (viewing as someone else): a session-only flip, like the
    // sidebar's Collapse all — never a save, so nothing to roll back either.
    if (!ref.current.persist) return
    const rollBack = () => {
      if (latest.current !== id) return
      setEnabledState(confirmed.current)
      toast.error('Could not save your shortcut setting. Please try again.')
    }
    // A server action REJECTS when the deployment moved on under an open tab.
    saveSingleKeyShortcuts(ref.current.ownerId, next).then(
      (res) => {
        if (res.error) return rollBack()
        confirmed.current = next
      },
      rollBack,
    )
  }, [])

  const value = useMemo<Ctx>(() => ({ enabled, setEnabled }), [enabled, setEnabled])
  return <SingleKeyCtx.Provider value={value}>{children}</SingleKeyCtx.Provider>
}

/** Are bare-character shortcuts live? True outside the provider, so an isolated
 *  component (or its test) keeps its keys. */
export function useSingleKeyShortcutsEnabled(): boolean {
  return useContext(SingleKeyCtx)?.enabled ?? true
}

/** Turn bare-character shortcuts on/off. Updates at once and saves in the
 *  background; on a failed save it rolls back and shows an error toast.
 *  Outside the provider it does nothing (no owner to save for). */
export function useSetSingleKeyShortcuts(): (enabled: boolean) => void {
  return useContext(SingleKeyCtx)?.setEnabled ?? NOOP
}
