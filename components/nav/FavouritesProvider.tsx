'use client'

// The person's favourite pages, shared by the sidebar block, the breadcrumb
// star, Cmd-K and Settings. Mounted by the dashboard layout inside the
// identity-keyed CmdKProvider. Only pages in this person's own palette list
// resolve (access removed / page retired / kill-switch off → hidden, and gone
// on the next save). Writes: whole-list snapshots through one serial queue.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { savePinnedPages } from '@/lib/settings/pinned-pages-actions'
import { MAX_PINNED_PAGES } from '@/lib/settings/pinned-pages'
import { createSerialSaver } from '@/lib/ui/serial-save'
import { anchoredPageByBareHref, pageFor as matchPage } from '@/lib/nav/favourite-match'
import { reorderArray } from '@/components/admin/queue-page/column-reorder'
import type { PalettePage } from '@/lib/cmdk/types'
import type { NavIconKey } from '@/lib/nav/admin-nav'

export const FAVOURITES_SETTINGS_HREF = '/dashboard/settings?section=display'

export type Favourite = { href: string; label: string; icon?: NavIconKey }
export interface FavouritesState {
  favourites: Favourite[]
  isPinned: (href: string) => boolean
  pageFor: (pathname: string, search: string) => PalettePage | null
  full: boolean
  persist: boolean
}
export interface FavouriteActions {
  toggle: (href: string) => void
  move: (href: string, toIndex: number) => void
  remove: (href: string) => void
}

const StateCtx = createContext<FavouritesState | null>(null)
const ActionsCtx = createContext<FavouriteActions | null>(null)
const NOOP: FavouriteActions = { toggle: () => {}, move: () => {}, remove: () => {} }
const EMPTY: FavouritesState = { favourites: [], isPinned: () => false, pageFor: () => null, full: false, persist: false }

export const useFavourites = (): FavouritesState => useContext(StateCtx) ?? EMPTY
export const useFavouriteActions = (): FavouriteActions => useContext(ActionsCtx) ?? NOOP
export function useOptionalFavourites(): (FavouritesState & FavouriteActions) | null {
  const s = useContext(StateCtx)
  const a = useContext(ActionsCtx)
  return useMemo(() => (s && a ? { ...s, ...a } : null), [s, a])
}

type Result = { ok?: true; error?: string }
const SAVE_FAILED = "Couldn't save your favourites"

interface Props {
  initial: string[]
  pages: ReadonlyArray<PalettePage>
  ownerId: string
  persist: boolean
  children: React.ReactNode
}

export default function FavouritesProvider({ initial, pages, ownerId, persist, children }: Props) {
  const router = useRouter()
  const byHref = useMemo(() => new Map(pages.map((p) => [p.href, p])), [pages])
  // A saved bare-path pin whose page this person only has with an #anchor (the Supervisor Guide) follows it.
  const anchored = useMemo(() => anchoredPageByBareHref(pages), [pages])
  // Raw saved list (may hold pages this person can no longer open). Every
  // read for counting or mutating goes through `allowed()`, which reconciles
  // with the CURRENT pages — a same-identity access refresh changes `pages`
  // without remounting this provider.
  const [hrefs, setHrefs] = useState<string[]>(initial)
  const current = useRef(hrefs)
  const ref = useRef({ persist, router, byHref, anchored })
  ref.current = { persist, router, byHref, anchored }
  const allowed = useCallback(() => {
    const { byHref: by, anchored: anc } = ref.current
    const out: string[] = []
    for (const raw of current.current) {
      const h = by.has(raw) ? raw : (anc.get(raw) ?? raw)
      if (by.has(h) && !out.includes(h)) out.push(h)
    }
    return out
  }, [])
  const saver = useRef<ReturnType<typeof createSerialSaver<string[], Result>>>(null)
  // ownerId is captured once, here: safe because this provider remounts on an identity
  // change (the layout keys CmdKProvider by user) and the server refuses a mismatched ownerId.
  if (saver.current === null) saver.current = createSerialSaver<string[], Result>((list) => savePinnedPages(ownerId, list))
  // Only the newest write's outcome counts: an older failure that a newer
  // queued write supersedes is not reported. `failed` = the newest write
  // failed, so leaving the dashboard retries it once (below).
  const gen = useRef(0)
  const failed = useRef(false)

  const commit = useCallback((next: string[]) => {
    if (!ref.current.persist) return
    current.current = next
    setHrefs(next)
    const mine = ++gen.current
    const settle = (ok: boolean) => {
      if (mine !== gen.current) return
      failed.current = !ok
      if (!ok) toast.error(SAVE_FAILED, { id: 'favourites-save' })
    }
    saver.current!.save(next).then((r) => settle(!r?.error), () => settle(false))
  }, [])

  useEffect(() => () => {
    if (failed.current && ref.current.persist) saver.current!.save(allowed()).catch(() => {})
  }, [allowed])

  const actions = useMemo<FavouriteActions>(() => ({
    toggle: (href) => {
      // Quiet while viewing as someone else: the cap toast (and its Open Settings
      // action) would point at a list this person cannot change.
      if (!ref.current.persist) return
      if (!ref.current.byHref.has(href)) return
      const list = allowed()
      if (list.includes(href)) return commit(list.filter((h) => h !== href))
      if (list.length >= MAX_PINNED_PAGES) {
        toast.error(`You can pin up to ${MAX_PINNED_PAGES} pages — remove one in Settings → Display.`, {
          id: 'favourites-cap',
          action: { label: 'Open Settings', onClick: () => ref.current.router.push(FAVOURITES_SETTINGS_HREF) },
        })
        return
      }
      commit([...list, href])
    },
    move: (href, toIndex) => {
      const list = allowed()
      const from = list.indexOf(href)
      if (from < 0) return
      const to = Math.max(0, Math.min(list.length - 1, toIndex))
      commit(reorderArray(list, from, to))
    },
    remove: (href) => commit(allowed().filter((h) => h !== href)),
  }), [commit, allowed])

  const state = useMemo<FavouritesState>(() => {
    const seen = new Set<string>()
    const favourites = hrefs.flatMap((raw) => {
      const p = byHref.get(raw) ?? byHref.get(anchored.get(raw) ?? '')
      if (!p || seen.has(p.href)) return []
      seen.add(p.href)
      return [{ href: p.href, label: p.label, ...(p.icon ? { icon: p.icon } : {}) }]
    })
    const set = new Set(favourites.map((f) => f.href))
    return {
      favourites,
      isPinned: (h) => set.has(h),
      pageFor: (pathname, search) => matchPage(pathname, search, pages),
      full: favourites.length >= MAX_PINNED_PAGES,
      persist,
    }
  }, [hrefs, byHref, anchored, pages, persist])

  return (
    <ActionsCtx.Provider value={actions}>
      <StateCtx.Provider value={state}>{children}</StateCtx.Provider>
    </ActionsCtx.Provider>
  )
}
