// components/cmdk/CmdKProvider.tsx
'use client'

import { useShortcutSection } from '@/components/shortcuts/ShortcutsContext'
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { usePathname } from 'next/navigation'
import { isPinConsumerPath } from '@/lib/cmdk/pin-consumers'
import type { PaletteCommand, PaletteItem, PalettePage, RecentItem, RecentRef } from '@/lib/cmdk/types'
import { MOBILE_NAV_DRAWER_ID, useMobileNav } from '@/components/nav/MobileNavContext'
import { canTakeFocus, focusFirstAvailable } from '@/lib/ui/focus-fallback'
import { hasActiveFocusTrap, isTopFocusTrap } from '@/lib/use-focus-trap'
import { readRecentRefs, resolveRecents, toRecentRef, writeRecent } from '@/lib/cmdk/recents'
import { toast } from 'sonner'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { formatModChord, usePlatformModKey } from '@/lib/ui/platform'
import { getPinnedDetachments, unpinDetachment } from '@/lib/dashboard/actions/my-sites'
import type { PinnedSite } from '@/lib/dashboard/actions/my-sites'
import { dispatchPinsChanged, onPinsChanged } from '@/lib/dashboard/pins-event'

type CmdKContextValue = {
  open: boolean
  setOpen: (v: boolean) => void
  pages: ReadonlyArray<PalettePage>
  commands: ReadonlyArray<PaletteCommand>
  recents: RecentItem[]
  pushRecent: (item: PaletteItem) => void
  /** People/site search + entity recents. Admins (full) and supervisors / SAs (own sites only). */
  entitySearch: boolean
  /** Which entity search runs: 'admin' = employees + detachments, Pinned, per-site scopes;
   *  'portal' = searchPortalEntities (own sites only), no Pinned, no scopes. */
  entityMode: EntityMode
  /** Admins only (null otherwise, and until the first load lands): the rendered
   *  "Pinned" list = the last good fetch minus unpins still in flight. Loaded
   *  lazily each time the palette opens; a failed load keeps the previous list. */
  pinnedSites: PinnedSite[] | null
  /** Unpin a site. The row disappears at once and stays hidden until the write
   *  settles; a failure toasts and re-reads the server's truth. Resolves when
   *  settled; never rejects. */
  unpinSite: (id: string) => Promise<void>
  /** True while an unpin for this site is in flight. */
  isUnpinPending: (id: string) => boolean
  /** A pinned site's name from the cache — INCLUDING one whose unpin is in
   *  flight (pinnedSites hides it), so the footer can keep naming it. */
  pinnedSiteName: (id: string) => string | undefined
  /** The one entry point for ⌘K and the top-bar search icon. false = refused
   *  (another focus trap, e.g. the shortcut help, owns the keyboard). */
  requestOpen: () => boolean
  /** Passed to CommandDialog: places focus on the opener (or #main-content)
   *  instead of Radix's trigger-less default, which left focus on <body>. A
   *  navigating pick (closeFocusToMain) goes to #main-content instead. */
  onCloseAutoFocus: (e: Event) => void
  /** Skip the focus restore for the NEXT close only (a command that opens
   *  another dialog, which then owns focus and its own return). */
  suppressCloseFocus: () => void
  /** For the NEXT close only, focus #main-content instead of the opener. A pick
   *  that navigates calls this: the opener is on the page being left, and the
   *  navigation may unmount it AFTER the close restores focus (slow route, no
   *  loading boundary), dropping focus to <body>. #main-content survives. */
  closeFocusToMain: () => void
  /** The element that had focus when the palette opened, or null. */
  takeReturnFocus: () => HTMLElement | null
}

export type EntityMode = 'admin' | 'portal'

const CmdKContext = createContext<CmdKContextValue | null>(null)

export function useCmdK(): CmdKContextValue {
  const ctx = useContext(CmdKContext)
  if (!ctx) throw new Error('useCmdK must be used inside <CmdKProvider>')
  return ctx
}

/** For surfaces that may render outside the provider (null there). */
export function useOptionalCmdK(): CmdKContextValue | null {
  return useContext(CmdKContext)
}

export function CmdKProvider({
  children,
  pages,
  commands,
  userId,
  entitySearch,
  entityMode = 'admin',
}: {
  children: ReactNode
  pages: ReadonlyArray<PalettePage>
  commands: ReadonlyArray<PaletteCommand>
  /** Recents are per user (cmdk:recents:<userId>). */
  userId: string
  /** People/site search + entity recents. Admins and supervisors / SAs. */
  entitySearch: boolean
  /** 'admin' (default): unscoped people/site search, Pinned sites, per-site scopes.
   *  'portal': the caller's own sites only; nothing pinned. */
  entityMode?: EntityMode
}) {
  // Pinned sites are an admin feature: the pinned read and unpin never run in portal mode.
  const pinsEnabled = entitySearch && entityMode === 'admin'
  const { setOpen: setDrawerOpen, triggerRef: hamburgerRef } = useMobileNav()
  const [open, setOpenState] = useState(false)
  const openRef = useRef(false)
  const returnFocusRef = useRef<HTMLElement | null>(null)
  const suppressRef = useRef(false)
  const toMainRef = useRef(false)
  /** Id of the pending drawer-release poll, if any (at most one). */
  const pendingOpenRef = useRef<number | null>(null)

  const setOpen = useCallback((v: boolean) => {
    if (v && !openRef.current) {
      const a = document.activeElement
      returnFocusRef.current = a instanceof HTMLElement && a !== document.body ? a : null
      suppressRef.current = false
      toMainRef.current = false
    }
    openRef.current = v
    setOpenState(v)
  }, [])

  const cancelPendingOpen = useCallback((): boolean => {
    if (pendingOpenRef.current === null) return false
    window.clearTimeout(pendingOpenRef.current)
    pendingOpenRef.current = null
    return true
  }, [])

  // A poll still pending at unmount must not set state on a dead provider.
  useEffect(() => () => { cancelPendingOpen() }, [cancelPendingOpen])

  /** The one entry point for ⌘K and the phone search icon. */
  const requestOpen = useCallback((): boolean => {
    // At most one poll: a stale one must not reopen a palette the user closed.
    cancelPendingOpen()
    const drawer = document.getElementById(MOBILE_NAV_DRAWER_ID)
    if (isTopFocusTrap(drawer)) {
      // The drawer's trap would fight Radix's. Close it, wait until it has really
      // released AND focus is back on the hamburger (SidebarShell does that), so
      // the hamburger is recorded as the opener, and only then open. Polled
      // (16 ms, 1 s cap); at the cap give up rather than open over a live trap.
      setDrawerOpen(false)
      const started = Date.now()
      const tick = () => {
        pendingOpenRef.current = null
        if (!isTopFocusTrap(drawer)) {
          if (hasActiveFocusTrap()) return // another trap took the keyboard meanwhile
          const h = hamburgerRef.current
          const a = document.activeElement
          const focusRestored =
            a === h || !canTakeFocus(h) || (!!a && a !== document.body && !drawer?.contains(a))
          if (focusRestored) { setOpen(true); return }
        }
        if (Date.now() - started > 1000) return
        pendingOpenRef.current = window.setTimeout(tick, 16)
      }
      pendingOpenRef.current = window.setTimeout(tick, 0)
      return true
    }
    // Shortcut help, a reason dialog, any hand-rolled modal: it owns the keyboard.
    if (hasActiveFocusTrap()) return false
    setOpen(true)
    return true
  }, [cancelPendingOpen, hamburgerRef, setDrawerOpen, setOpen])

  // Radix restores focus only to a registered DialogTrigger, and this palette has
  // none, so without this every close left focus on <body>. Both flags are
  // one-shot: consumed (and cleared) here, and cleared again on every open.
  const onCloseAutoFocus = useCallback((e: Event) => {
    e.preventDefault()
    const toMain = toMainRef.current
    toMainRef.current = false
    if (suppressRef.current) { suppressRef.current = false; return }
    // focusFirstAvailable falls back to #main-content once its candidates fail.
    focusFirstAvailable(toMain ? [] : [returnFocusRef.current])
  }, [])
  const suppressCloseFocus = useCallback(() => { suppressRef.current = true }, [])
  const closeFocusToMain = useCallback(() => { toMainRef.current = true }, [])
  const takeReturnFocus = useCallback(() => returnFocusRef.current, [])

  // Stored references; resolved against the CURRENT pages/commands below, so a
  // renamed page shows its new label and a removed one drops out.
  const [refs, setRefs] = useState<RecentRef[]>([])

  // Load this user's recents when the palette opens (client-only) — not on
  // mount. This provider wraps every dashboard page: a mount-time state change
  // here is a new context value, and React pushes that into every Suspense
  // boundary still streaming below it and renders those on the client, leaving
  // the server copy parked as duplicate DOM (see lib/ui/keyed-registry.ts).
  // Only the open palette lists recents; a layout effect fills them in before
  // its first frame paints.
  useLayoutEffect(() => {
    if (open) setRefs(readRecentRefs(userId))
  }, [open, userId])

  const recents = useMemo(
    () => resolveRecents(refs, { pages, commands, entities: entitySearch }),
    [refs, pages, commands, entitySearch],
  )

  // Global ⌘K / Ctrl+K listener
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'k') return
      if (openRef.current) { e.preventDefault(); setOpen(false); return }
      // A second ⌘K while the drawer-release poll is pending cancels it (toggle).
      if (cancelPendingOpen()) { e.preventDefault(); return }
      if (requestOpen()) e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [cancelPendingOpen, requestOpen, setOpen])

  const pushRecent = useCallback((item: PaletteItem) => {
    writeRecent(userId, toRecentRef(item, Date.now()))
    setRefs(readRecentRefs(userId))
  }, [userId])

  // ---- Pinned sites (admin mode only) -------------------------------------------
  // `pinned` is the last good fetch (null = never loaded); `pendingUnpins` are
  // ids whose unpin write is in flight. The RENDERED list is the first minus
  // the second. `generation` is bumped whenever the cache's meaning changes (an
  // unpin starts or settles, an outside pin change): a fetch captured an older
  // generation could carry pre-change data, so its result is dropped.
  const [pinned, setPinned] = useState<PinnedSite[] | null>(null)
  const [pendingUnpins, setPendingUnpins] = useState<ReadonlySet<string>>(() => new Set())
  const pinnedRef = useRef<PinnedSite[] | null>(null)
  const pendingRef = useRef<Set<string>>(new Set())
  const generationRef = useRef(0)
  const inflightRef = useRef<{ generation: number } | null>(null)
  /** A read finished but was dropped (its generation went stale): the data it
   *  carried was never shown. Cleared whenever a read for the current
   *  generation is requested. */
  const droppedRef = useRef(false)
  /** Tail of the unpin write queue (null = idle). Writes run one at a time. */
  const unpinTailRef = useRef<Promise<void> | null>(null)
  const mountedRef = useRef(true)
  // A palette unpin must refresh the server-rendered pin consumers (Launchpad,
  // detachments list) — only when one of them is the current page. A ref keeps
  // unpinSite's identity stable across navigations.
  const safeRefresh = useSafeRefresh()
  const pathname = usePathname()
  const pathnameRef = useRef(pathname)
  useEffect(() => { pathnameRef.current = pathname }, [pathname])
  /** True while THIS provider dispatches its own pins-changed event. */
  const selfDispatchRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const setCache = useCallback((next: PinnedSite[] | null) => {
    pinnedRef.current = next
    setPinned(next)
  }, [])
  const setPending = useCallback((mutate: (s: Set<string>) => void) => {
    const next = new Set(pendingRef.current)
    mutate(next)
    pendingRef.current = next
    setPendingUnpins(next)
  }, [])

  const refreshPinned = useCallback(() => {
    if (!pinsEnabled) return
    const generation = generationRef.current
    droppedRef.current = false
    // Join a request for the SAME generation; one for an older generation is
    // going to be dropped, so it must not stand in for this one.
    if (inflightRef.current?.generation === generation) return
    const mine = { generation }
    inflightRef.current = mine
    void getPinnedDetachments().then(
      (list) => {
        if (inflightRef.current === mine) inflightRef.current = null
        if (!mountedRef.current) return
        if (generationRef.current !== generation) { droppedRef.current = true; return }
        setCache(list)
      },
      () => {
        // A failed read keeps the previous list (or none): the Pinned group is
        // a passive extra, not worth a toast.
        if (inflightRef.current === mine) inflightRef.current = null
      },
    )
  }, [pinsEnabled, setCache])

  // Every open (not every Results mount: a reopen during the exit animation
  // never remounts it) re-reads the pins. The cached list shows meanwhile.
  useEffect(() => {
    if (open && pinsEnabled) refreshPinned()
  }, [open, pinsEnabled, refreshPinned])

  // A pin changed somewhere else (the star on a site page). Anything fetched
  // before now may be stale. An unpin drops from the cache at once; the re-read
  // happens when the palette is open (a closed one re-reads on its next open).
  useEffect(() => {
    if (!pinsEnabled) return
    return onPinsChanged((detail) => {
      if (selfDispatchRef.current) return // our own unpin: already applied
      generationRef.current += 1
      if (!detail.pinned && pinnedRef.current) {
        setCache(pinnedRef.current.filter((p) => p.id !== detail.id))
      }
      if (openRef.current) refreshPinned()
    })
  }, [pinsEnabled, refreshPinned, setCache])

  const unpinSite = useCallback(async (id: string): Promise<void> => {
    if (!pinsEnabled || pendingRef.current.has(id)) return
    setPending((s) => { s.add(id) })
    generationRef.current += 1
    let result: Awaited<ReturnType<typeof unpinDetachment>>
    try {
      // The unpin RPC is atomic, but each response carries the whole list: two
      // in flight could settle out of order and leave an OLDER snapshot as
      // result.pinned. So each write starts only after the previous one SETTLED (success,
      // error or throw alike — a failure must not wedge the queue). An idle
      // queue calls straight through, with no extra tick.
      const tail = unpinTailRef.current
      const call = tail ? tail.then(() => unpinDetachment(id)) : unpinDetachment(id)
      const settled = call.then(() => {}, () => {})
      unpinTailRef.current = settled
      void settled.then(() => { if (unpinTailRef.current === settled) unpinTailRef.current = null })
      result = await call
    } catch {
      result = { error: 'Failed to unpin.' }
    }
    setPending((s) => { s.delete(id) })
    generationRef.current += 1
    if ('error' in result) {
      // No event: nothing changed. Re-read, so whatever DID happen server-side shows.
      if (mountedRef.current) {
        toast.error(result.error)
        refreshPinned()
      }
      return
    }
    // The server's list is the truth for which of the cached sites survive
    // (an overlapping unpin that has not landed yet stays hidden via pending).
    const survivors = new Set(result.pinned)
    const cached = pinnedRef.current
    if (cached) setCache(cached.filter((p) => survivors.has(p.id)))
    selfDispatchRef.current = true
    try {
      dispatchPinsChanged({ id, pinned: false })
    } finally {
      selfDispatchRef.current = false
    }
    if (mountedRef.current && isPinConsumerPath(pathnameRef.current)) void safeRefresh({ skipIf: () => !isPinConsumerPath(pathnameRef.current) }) // the unpin is saved and the cache painted: a probed repaint of the page behind the palette (live guard: a navigation during the probe or a later Retry / online retry never refreshes a non-pin page); the provider stays mounted through it
    // The generation bump above dropped any read in flight — or one that had
    // already landed (droppedRef: only worth a re-read while the palette is
    // open, a closed one reads on its next open); and with no cache there is
    // nothing to filter. Either way, read again.
    if (
      mountedRef.current &&
      (!pinnedRef.current || inflightRef.current || (droppedRef.current && openRef.current))
    ) {
      refreshPinned()
    }
  }, [pinsEnabled, refreshPinned, safeRefresh, setCache, setPending])

  const pinnedSites = useMemo(
    () => (pinsEnabled && pinned ? pinned.filter((p) => !pendingUnpins.has(p.id)) : null),
    [pinsEnabled, pinned, pendingUnpins],
  )
  const isUnpinPending = useCallback((id: string) => pendingUnpins.has(id), [pendingUnpins])
  const pinnedSiteName = useCallback(
    (id: string) => (pinsEnabled ? pinned?.find((p) => p.id === id)?.name : undefined),
    [pinsEnabled, pinned],
  )

  const value = useMemo(
    () => ({
      open, setOpen, pages, commands, recents, pushRecent, entitySearch, entityMode,
      pinnedSites, unpinSite, isUnpinPending, pinnedSiteName,
      requestOpen, onCloseAutoFocus, suppressCloseFocus, closeFocusToMain, takeReturnFocus,
    }),
    [
      open, setOpen, pages, commands, recents, pushRecent, entitySearch, entityMode,
      pinnedSites, unpinSite, isUnpinPending, pinnedSiteName,
      requestOpen, onCloseAutoFocus, suppressCloseFocus, closeFocusToMain, takeReturnFocus,
    ],
  )

  return (
    <CmdKContext.Provider value={value}>
      <CmdKSearchShortcutSection entitySearch={entitySearch} entityMode={entityMode} />
      {children}
    </CmdKContext.Provider>
  )
}

/** The palette's line on the shortcut help screen. A leaf of its own, NOT part of
 *  CmdKProvider's body: usePlatformModKey() re-renders right after hydration (the
 *  server cannot see the device), and that update on this provider — which wraps
 *  every dashboard page — would make React client-render each Suspense boundary
 *  still streaming below it (see the comment at the top of the layout-provider
 *  streaming test). Here only this null-rendering leaf updates. */
function CmdKSearchShortcutSection({ entitySearch, entityMode }: { entitySearch: boolean; entityMode: EntityMode }) {
  // The label for this device (Ctrl until it is known: server + first render).
  const mod = usePlatformModKey()
  useShortcutSection({
    title: 'Search',
    order: 90,
    scope: 'global',
    items: [{ keys: [formatModChord(mod, 'K')], label: !entitySearch ? 'Search pages and actions' : entityMode === 'portal' ? 'Search pages, people, sites and actions' : 'Search pages, people and actions' }],
  })
  return null
}
