// lib/forms/use-controlled-draft.ts
'use client'

// Draft auto-save for CONTROLLED / CONDITIONALLY-RENDERED fields (spec §4.2).
// The consumer passes a fresh snapshot of its draftable state every render;
// we persist it debounced. Restore happens once in a mount effect (SSR-safe)
// and is exposed as `restored` — the CONSUMER applies it to its own setStates
// (which re-renders gated sections; a controlled field shows its restored
// value whenever it next mounts).
//
// Selection rule (spec §2): use this whenever any draftable field is
// controlled (value+onChange) or conditionally rendered. For forms whose
// draftable fields are all always-rendered uncontrolled native inputs, use
// useNativeDraft instead.

import { useCallback, useEffect, useRef, useState } from 'react'
import { isPristine, readDraft, removeDraft, writeDraft } from './draft-storage'
import { useDraftPaused } from './draft-pause-context'

interface Options {
  storageKey: string
  /** Gate for unstable keys (e.g. an id that resolves after mount). */
  enabled?: boolean
  debounceMs?: number
  ttlMs?: number
}

export function useControlledDraft<T extends Record<string, unknown>>(
  value: T,
  { storageKey, enabled = true, debounceMs = 500, ttlMs }: Options,
): { restored: Partial<T> | null; restoredAt: number | null; clear: () => void; flush: (atSubmit?: boolean) => void } {
  const [restored, setRestored] = useState<Partial<T> | null>(null)
  const [restoredAt, setRestoredAt] = useState<number | null>(null)
  const restoredOnce = useRef(false)
  // Paused (see DraftPauseContext): no write, no remove. Part of the write effect's deps so a timer queued before the pause is cleared.
  const paused = useDraftPaused()
  const pausedRef = useRef(paused)
  useEffect(() => { pausedRef.current = paused })
  // The autosave still waiting on its timer, for flush(). The write effect's cleanup drops it together with the timer.
  const waitingRef = useRef<((atSubmit?: boolean) => void) | null>(null)

  // Restore once, on mount or when `enabled` flips true.
  useEffect(() => {
    if (!enabled || restoredOnce.current) return
    restoredOnce.current = true
    const draft = readDraft(storageKey, ttlMs)
    if (!draft) return
    setRestored(draft.data as Partial<T>)
    setRestoredAt(draft.savedAt)
  }, [enabled, storageKey, ttlMs])

  // Persist the live snapshot, debounced. Keyed on the snapshot's JSON (not
  // object identity) so unrelated parent re-renders don't restart the timer.
  // This effect re-firing on every content change is the fix for the old
  // use-form-draft frozen-initializer bug.
  const json = JSON.stringify(value)
  useEffect(() => {
    if (!enabled || paused) return
    const data = JSON.parse(json) as Record<string, unknown>
    if (isPristine(data)) return // never clobber a stored draft with blanks
    const write = (atSubmit?: boolean) => {
      clearTimeout(t)
      waitingRef.current = null
      writeDraft(storageKey, data, Date.now(), atSubmit)
    }
    const t = setTimeout(write, debounceMs)
    waitingRef.current = write
    return () => {
      clearTimeout(t)
      waitingRef.current = null
    }
  }, [json, enabled, paused, storageKey, debounceMs])

  // clear()/discard() are called by consumers AFTER an awaited action, from the callback they captured at submit time, so
  // they read the CURRENT pause through a ref, not the render they were created in. Accepted trade-off: a lock that lands
  // while the action is in flight keeps the draft even if the first account's filing really succeeded (the client cannot tell
  // which account the action ran as); the restored-draft banner's Discard recovers it once that account is back.
  const clear = useCallback(() => {
    if (pausedRef.current) return
    removeDraft(storageKey)
  }, [storageKey])

  // Write a waiting autosave NOW; nothing waiting (or paused / disabled), nothing happens. `atSubmit`: see writeDraft; the
  // timer is dropped even when the slot is left to another tab.
  const flush = useCallback((atSubmit?: boolean) => { waitingRef.current?.(atSubmit) }, [])

  return { restored, restoredAt, clear, flush }
}
