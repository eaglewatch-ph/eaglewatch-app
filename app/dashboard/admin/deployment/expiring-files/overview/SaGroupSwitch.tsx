// app/dashboard/admin/deployment/expiring-files/overview/SaGroupSwitch.tsx
'use client'

// The "Group single post stores by SA" switch of the Overview's two per-detachment tables, and the hook that remembers its choice. Default ON.
// The choice lives in localStorage like the Ranked table's sort / paper, but NOTHING depends on it. Both tables share ONE module-level store
// (read through useSyncExternalStore), so flipping the switch in one table moves the other in the same tab at once, and another tab's flip
// arrives through the storage event. The server snapshot is always ON, so the server HTML and the first hydrating render agree and the
// remembered OFF is applied right after (never during render). Every storage call is try/catch: with storage blocked the switch starts ON
// and still works, in memory, while a table is on screen.

import { useCallback, useEffect, useId, useRef, useSyncExternalStore } from 'react'
import { Switch } from '@/components/ui/switch'
import { TAP_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** One preference for both tables: set it once and it holds for the next visit of either. */
export const SA_GROUPING_STORAGE_KEY = 'ef-doc201-group-sa'

const listeners = new Set<() => void>()
/** Only set while localStorage refuses the write: the choice then lives here while a table is on screen. */
let memoryChoice: boolean | null = null
/** Counts the switch flips made in this tab, so a table can tell "the remembered choice arrived" from "the other table was flipped". */
let flips = 0

function readChoice(): boolean {
  // A choice kept in memory is newer than whatever storage holds: it is only set when the write was refused (a storage event drops it).
  if (memoryChoice !== null) return memoryChoice
  try {
    const raw = localStorage.getItem(SA_GROUPING_STORAGE_KEY)
    if (raw === '0') return false
    if (raw === '1') return true
  } catch {
    /* localStorage unavailable / private mode: nothing remembered */
  }
  return true
}

function writeChoice(next: boolean) {
  flips += 1
  try {
    localStorage.setItem(SA_GROUPING_STORAGE_KEY, next ? '1' : '0')
    memoryChoice = null
  } catch {
    memoryChoice = next // quota / private mode: the choice still holds until the page is left
  }
  listeners.forEach((l) => l())
}

function subscribe(onChange: () => void) {
  listeners.add(onChange)
  const onStorage = (e: StorageEvent) => {
    if (e.key !== SA_GROUPING_STORAGE_KEY && e.key !== null) return
    memoryChoice = null // another tab wrote (or cleared) the stored choice: it is the newer one, so a choice kept here must not shadow it
    onChange()
  }
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(onChange)
    window.removeEventListener('storage', onStorage)
    // With blocked storage the choice lived only while a table showed it (as before this store): the last one leaving forgets it.
    if (listeners.size === 0) memoryChoice = null
  }
}

/** How a table's switch moved without that table's own handler: the remembered choice was restored after mount, or the other table was flipped. */
export type SaGroupingChange = 'restored' | 'followed'

/**
 * [grouping on?, set it]. `onChange` fires only when the value moves for a reason OTHER than this caller's own `set` (the caller already
 * handles its own flip, e.g. back to page 1): 'restored' = the remembered choice arrived after mount, 'followed' = another switch was flipped.
 */
export function useSaGroupingPref(onChange?: (kind: SaGroupingChange, on: boolean) => void): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribe, readChoice, () => true)
  const flipsAtMount = useRef(flips)
  const seen = useRef(on)
  const own = useRef(false)
  const latest = useRef(onChange)
  latest.current = onChange
  useEffect(() => {
    if (seen.current === on) return
    seen.current = on
    if (own.current) { own.current = false; return }
    latest.current?.(flips === flipsAtMount.current ? 'restored' : 'followed', on)
  }, [on])
  const set = useCallback((next: boolean) => {
    writeChoice(next)
    // Own only when this set moves the value this table last saw: a set() that nets out (flipped and flipped back in one batch) must not
    // leave the mark behind to swallow the next 'followed' callback.
    own.current = readChoice() !== seen.current
  }, [])
  return [on, set]
}

export default function SaGroupSwitch({ checked, onChange, className }: { checked: boolean; onChange: (on: boolean) => void; className?: string }) {
  const id = useId()
  return (
    <label htmlFor={id} className={cn(TAP_MD, 'inline-flex items-center gap-2 text-xs text-gray-700 cursor-pointer', className)}>
      {/* tap-ok: the 44px box is the wrapping <label> (a tap on it toggles the switch); the track itself must not grow, so the switch carries a 44px hit slop of its own */}
      <Switch id={id} size="sm" className={TAP_SLOP_FIXED_MD} checked={checked} onCheckedChange={onChange} />
      Group single post stores by SA
    </label>
  )
}
