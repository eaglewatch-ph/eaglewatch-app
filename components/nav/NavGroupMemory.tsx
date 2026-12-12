'use client'

// components/nav/NavGroupMemory.tsx
//
// Remembers which sidebar groups a person keeps open, and folds them all at
// once (Collapse / Expand all, Settings → Reset sidebar). Mounted by the
// dashboard layout INSIDE the identity-keyed CmdKProvider, so starting or
// stopping "view as" remounts it with the new person's saved set.
//
// Writes: one serial queue (lib/ui/serial-save.ts). Toggles are debounced
// into one whole-set save; Reset is a barrier the queue never coalesces away,
// so an older save can never land after it. Nothing is saved — and the saved
// set is not touched — while viewing as someone else; the server refuses
// those writes too (pref-write-guard).

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { usePathname } from 'next/navigation'
import { resetNavOpenGroups, saveNavOpenGroups } from '@/lib/settings/nav-open-groups-actions'
import { createSerialSaver } from '@/lib/ui/serial-save'
import { createValueStore, useStoreValue, type ValueStore } from '@/lib/ui/value-store'
import { isGroupActive } from '@/lib/nav/active'
import type { NavGroupDescriptor } from '@/lib/nav/visibility'
import { useShortcutSection } from '@/components/shortcuts/ShortcutsContext'
import { useFoldShortcut, FOLD_SHORTCUT } from './useFoldShortcut'

export const NAV_GROUPS_SAVE_DELAY_MS = 800

type Result = { ok?: true; error?: string }

export interface NavGroupActions {
  isSaved: (label: string) => boolean
  record: (label: string, open: boolean) => void
  report: (label: string, open: boolean) => void
  unreport: (label: string) => void
  collapseAll: () => void
  expandAll: () => void
  /** `onPrevious` is called, only after a successful reset that wiped something, with the FULL saved set as it was
   *  (not the visible-filtered list) — hand it to `restore` to undo. */
  reset: (onPrevious?: (previous: string[]) => void) => Promise<Result>
  /** Puts a previously saved set back (Undo of reset): same persist gate, serial queue and debounce
   *  cancel as the other writes, and re-opens those groups in the live sidebar. */
  restore: (labels: string[]) => Promise<Result>
}
// 'restore' = open exactly `keep` (plus the current page's group), close the rest.
export type NavFold = { n: number; mode: 'collapse' | 'expand' | 'restore'; keep?: string[] }
export type NavGroupState = { canCollapse: boolean; canExpand: boolean; groupCount: number; savedLabels: string[]; persist: boolean }

const noop = () => {}
const ActionsCtx = createContext<NavGroupActions>({
  isSaved: () => false, record: noop, report: noop, unreport: noop, collapseAll: noop, expandAll: noop,
  reset: async () => ({ error: 'Not available' }),
  restore: async () => ({ error: 'Not available' }),
})
const FoldCtx = createContext<NavFold>({ n: 0, mode: 'collapse' })

// The derived state is NOT published as a context value. Groups report their open state from effects while the
// page hydrates, which would change the value above the page's still-dehydrated Suspense boundaries; React then
// client-renders those boundaries and every id on the page exists twice (#1452). The context carries a store that
// never changes; readers subscribe to it (lib/ui/value-store.ts, same idea as lib/ui/keyed-registry.ts, #1387).
const sameState = (a: NavGroupState, b: NavGroupState) =>
  a.canCollapse === b.canCollapse && a.canExpand === b.canExpand && a.groupCount === b.groupCount &&
  a.persist === b.persist && a.savedLabels.length === b.savedLabels.length &&
  a.savedLabels.every((l, i) => l === b.savedLabels[i])

const StateCtx = createContext<ValueStore<NavGroupState>>(
  createValueStore<NavGroupState>({ canCollapse: false, canExpand: false, groupCount: 0, savedLabels: [], persist: false }, sameState),
)

export const useNavGroupMemory = () => useContext(ActionsCtx)
export const useNavFold = () => useContext(FoldCtx)
export const useNavGroupState = (): NavGroupState => {
  return useStoreValue(useContext(StateCtx))
}

interface Props {
  /** null = never customised. */
  initial: string[] | null
  /** False while impersonating (and when signed out). */
  persist: boolean
  /** The profile id this memory belongs to; every save names it. */
  ownerId: string
  /** The groups this viewer's sidebar renders (lib/nav/visibility). */
  visibleGroups: NavGroupDescriptor[]
  children: React.ReactNode
}

export default function NavGroupMemory({ initial, persist, ownerId, visibleGroups, children }: Props) {
  const pathname = usePathname() ?? ''
  const visible = useMemo(() => visibleGroups.map((g) => g.label), [visibleGroups])
  const active = useMemo(
    () => new Set(visibleGroups.filter((g) => isGroupActive(pathname, g)).map((g) => g.label)),
    [visibleGroups, pathname],
  )

  const saved = useRef<Set<string>>(null)
  if (saved.current === null) saved.current = new Set(initial ?? [])
  const [savedVersion, setSavedVersion] = useState(0)
  const live = useRef(new Map<string, boolean>())
  const [liveVersion, setLiveVersion] = useState(0)
  const [fold, setFold] = useState<NavFold>({ n: 0, mode: 'collapse' })
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const saver = useRef<ReturnType<typeof createSerialSaver<string[] | null, Result>>>(null)
  // ownerId is captured once, here: safe because this provider remounts on an identity
  // change (the layout keys CmdKProvider by user) and the server refuses a mismatched ownerId.
  if (saver.current === null) {
    saver.current = createSerialSaver<string[] | null, Result>((p) =>
      p === null ? resetNavOpenGroups(ownerId) : saveNavOpenGroups(ownerId, p))
  }
  // Read through refs inside the stable action callbacks.
  const ref = useRef({ persist, active, visible })
  ref.current = { persist, active, visible }

  // Only the newest write's outcome counts: an older failure that a newer
  // queued write supersedes is not "unsaved". `failed` = the newest write
  // failed, so leaving the dashboard retries it once (below).
  const gen = useRef(0)
  const failed = useRef(false)
  const queueSave = useCallback(() => {
    const mine = ++gen.current
    // Actions reject when a deploy retires their id; a missed save only means
    // the groups open the old way next visit — no toast for groups.
    saver.current!.save([...saved.current!]).then(
      (r) => { if (mine === gen.current) failed.current = !!r?.error },
      () => { if (mine === gen.current) failed.current = true },
    )
  }, [])
  const cancelTimer = useCallback(() => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null }
  }, [])
  const replaceSaved = useCallback((next: Set<string>) => {
    saved.current = next
    setSavedVersion((v) => v + 1)
  }, [])

  const actions = useMemo<NavGroupActions>(() => ({
    isSaved: (label) => saved.current!.has(label),
    record: (label, open) => {
      if (!ref.current.persist) return
      const next = new Set(saved.current!)
      if (open) next.add(label)
      else next.delete(label)
      replaceSaved(next)
      cancelTimer()
      timer.current = setTimeout(() => { timer.current = null; queueSave() }, NAV_GROUPS_SAVE_DELAY_MS)
    },
    report: (label, open) => {
      if (live.current.get(label) === open) return
      live.current.set(label, open)
      setLiveVersion((v) => v + 1)
    },
    unreport: (label) => {
      if (live.current.delete(label)) setLiveVersion((v) => v + 1)
    },
    collapseAll: () => {
      setFold((f) => ({ n: f.n + 1, mode: 'collapse' }))
      if (!ref.current.persist) return
      cancelTimer()
      replaceSaved(new Set([...saved.current!].filter((l) => ref.current.active.has(l))))
      queueSave()
    },
    expandAll: () => {
      setFold((f) => ({ n: f.n + 1, mode: 'expand' }))
      if (!ref.current.persist) return
      cancelTimer()
      replaceSaved(new Set(ref.current.visible))
      queueSave()
    },
    reset: async (onPrevious) => {
      if (!ref.current.persist) return { error: 'Not available while viewing as someone else.' }
      cancelTimer()
      const previous = [...saved.current!]
      replaceSaved(new Set())
      setFold((f) => ({ n: f.n + 1, mode: 'collapse' }))
      const mine = ++gen.current
      try {
        const r = await saver.current!.barrier(null)
        if (mine === gen.current) failed.current = !!r?.error
        if (r?.ok && previous.length > 0) onPrevious?.(previous)
        return r
      } catch {
        if (mine === gen.current) failed.current = true
        return { error: 'Could not reset the sidebar' }
      }
    },
    restore: async (labels) => {
      if (!ref.current.persist) return { error: 'Not available while viewing as someone else.' }
      cancelTimer()
      replaceSaved(new Set(labels))
      setFold((f) => ({ n: f.n + 1, mode: 'restore', keep: labels }))
      const mine = ++gen.current
      try {
        // A plain save, not a barrier: it queues after the reset barrier (a save never merges into one), and a toggle
        // made while it is in flight may still coalesce into it as the newer snapshot.
        const r = await saver.current!.save([...saved.current!])
        if (mine === gen.current) failed.current = !!r?.error
        return r
      } catch {
        if (mine === gen.current) failed.current = true
        return { error: 'Could not restore the sidebar' }
      }
    },
  }), [cancelTimer, queueSave, replaceSaved])

  // Leaving the dashboard (sign out) with unsaved changes — a pending debounce
  // or a newest write that failed — tries once more, through the same queue
  // (never a second concurrent request). Best-effort: after sign-out the
  // server correctly refuses it.
  useEffect(() => () => {
    const pending = timer.current !== null
    if (timer.current) { clearTimeout(timer.current); timer.current = null }
    if ((pending || failed.current) && ref.current.persist) saver.current!.save([...saved.current!]).catch(() => {})
  }, [])

  const state = useMemo<NavGroupState>(() => {
    const savedVisible = visible.filter((l) => saved.current!.has(l))
    const reported = live.current.size > 0
    const canCollapse = reported
      ? [...live.current].some(([l, open]) => open && !active.has(l))
      : savedVisible.some((l) => !active.has(l))
    // Expand all has work to do whenever a visible group is closed. Once groups report, that includes
    // the current page's group (NavGroup lets the person close it); before they report (SSR / first
    // paint) it is assumed open, as NavGroup renders it.
    const canExpand = reported
      ? visible.some((l) => live.current.get(l) === false)
      : visible.some((l) => !active.has(l) && !saved.current!.has(l))
    return { canCollapse, canExpand, groupCount: visible.length, savedLabels: savedVisible, persist }
    // savedVersion / liveVersion are the change signals for the two refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refs read on purpose; the versions are the deps
  }, [visible, active, persist, savedVersion, liveVersion])

  // Created once, from the first render's state: before any group reports, that is exactly what the server rendered.
  const store = useRef<ValueStore<NavGroupState>>(null)
  if (store.current === null) store.current = createValueStore(state, sameState)
  // After render, so a report() from a child effect reaches the readers before the paint (a layout effect, like the
  // other providers) without changing the context value.
  useLayoutEffect(() => { store.current!.set(state) }, [state])

  useFoldShortcut(state.canCollapse ? actions.collapseAll : actions.expandAll, state.groupCount >= 2)
  useShortcutSection(state.groupCount >= 2
    ? { title: 'Sidebar', order: 90, scope: 'global', items: [{ keys: [FOLD_SHORTCUT, '⌥ ⇧ C'], label: 'Collapse or expand all sidebar groups' }] }
    : null)

  return (
    <ActionsCtx.Provider value={actions}>
      <FoldCtx.Provider value={fold}>
        <StateCtx.Provider value={store.current}>{children}</StateCtx.Provider>
      </FoldCtx.Provider>
    </ActionsCtx.Provider>
  )
}
