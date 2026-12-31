// components/cmdk/useCommandActions.ts
'use client'

import { useCallback } from 'react'
import { toast } from 'sonner'
import { usePathname, useSearchParams } from 'next/navigation'
import { signOutAction } from '@/app/(auth)/signout-action'
import { useOpenShortcutsHelp } from '@/components/shortcuts/ShortcutsContext'
import { useNavGroupMemory, useNavGroupState } from '@/components/nav/NavGroupMemory'
import { useOptionalFavourites } from '@/components/nav/FavouritesProvider'
import { focusFirstAvailable } from '@/lib/ui/focus-fallback'
import { useOptionalCmdK } from './CmdKProvider'
import { isOnline } from '@/lib/offline/use-online-status'
import { leaveIfAlreadySignedOut, signOutIfGated } from '@/lib/auth/already-signed-out'
import { beforeSignOut } from '@/lib/offline/clear-user-data'
import { releaseSignedOutLatch } from '@/lib/offline/notices'
import { countWaiting } from '@/lib/offline/use-queue-pending'

type CommandActionMap = Record<string, () => void | Promise<void>>

// Fixed id so repeated Cmd-K sign-outs replace the toast instead of stacking.
const OFFLINE = [
  "Offline — can't sign out",
  { id: 'cmdk-signout-offline', description: 'Reconnect, then try again.' },
] as const

/** Signs out unless offline RIGHT NOW. Called at every point that would submit,
 *  since connectivity can change between asking and confirming. */
async function signOutIfOnline(): Promise<void> {
  if (!isOnline()) {
    toast.error(...OFFLINE)
    return // offline: no sign-out happens, so nothing is latched or cleared
  }
  // Latch, notify tabs, drop the AI wording switch cache and tidy this phone's offline data (capped; never blocks).
  const attemptId = await beforeSignOut()
  try {
    await signOutAction()
  } catch (e) {
    // Session already gone (the middleware's 401): signed out, so go to /login. Not a failure; the latch stays set.
    // A redirect('/login') rejection (a normal sign-out) is not that: it falls through, as before.
    if (leaveIfAlreadySignedOut(e)) return
    if (await signOutIfGated(e)) return // a blocked account: the action is refused, the route is not
    releaseSignedOutLatch(attemptId) // a failed sign-out must not keep seeding blocked until reload (F8)
    throw e
  }
}

/** Runs `fn` once the Cmd-K palette has fully unmounted. Radix keeps
 *  DialogContent mounted through its ~200ms exit animation, with aria-hidden on
 *  everything else, so a dialog opened sooner is hidden from AT and its focus
 *  trap records a soon-gone opener. Gives up after 1s. */
// `started` is required, not defaulted: lint:clock-render (R2) blocks a clock
// read as a parameter default in client-reachable code.
function whenPaletteGone(fn: () => void, started: number) {
  if (!document.querySelector('[data-slot="dialog-content"]') || Date.now() - started > 1000) {
    fn()
    return
  }
  window.setTimeout(() => whenPaletteGone(fn, started), 16)
}

/** The page the person is on, if it can be a favourite (and favourites are
 *  theirs to change — not while an admin is viewing as someone else). */
function useThisPage() {
  const fav = useOptionalFavourites()
  const pathname = usePathname() ?? ''
  const search = useSearchParams()?.toString() ?? ''
  const page = fav && fav.persist ? fav.pageFor(pathname, search) : null
  return { fav, page, pinned: !!page && !!fav?.isPinned(page.href) }
}

// Maps command id → client-invoked action. Only commands that DON'T navigate
// via href need an entry here. Everything else uses href navigation in onSelect.
export function useCommandActions(): CommandActionMap {
  const openHelp = useOpenShortcutsHelp()
  const cmdk = useOptionalCmdK()
  const nav = useNavGroupMemory()
  const here = useThisPage()

  // Same guards as the account menu's SignOutMenuItem: blocked offline, asks
  // first when reports are waiting. The palette has no userId, so this counts
  // every waiting item on the device.
  const doSignOut = useCallback(async () => {
    if (!isOnline()) {
      toast.error(...OFFLINE)
      return
    }
    let waiting = 0
    try {
      waiting = await countWaiting()
    } catch {
      // IndexedDB unavailable: nothing can be queued.
    }
    if (waiting > 0) {
      toast.warning(`${waiting} ${waiting === 1 ? 'report is' : 'reports are'} waiting to send on this device`, {
        id: 'cmdk-signout-waiting',
        description: 'They stay here and send the next time their author signs in on this device.',
        action: { label: 'Sign out anyway', onClick: () => { void signOutIfOnline() } },
      })
      return
    }
    await signOutIfOnline()
  }, [])

  // CmdKResults.onSelect closes the palette in the same click; open the help
  // screen only once the palette is gone.
  const doShortcuts = useCallback(() => {
    // The palette's close would otherwise focus its opener AFTER help opened,
    // pulling focus out from under the help screen.
    cmdk?.suppressCloseFocus()
    const opener = cmdk?.takeReturnFocus() ?? null
    window.setTimeout(() => whenPaletteGone(() => {
      // Focus a real element first: help's trap records the opener at open
      // time and returns focus there on Escape.
      focusFirstAvailable([opener])
      openHelp()
    }, Date.now()), 0)
  }, [openHelp, cmdk])

  return {
    'auth.sign-out': doSignOut,
    'help.shortcuts': doShortcuts,
    'nav.collapse-all': nav.collapseAll,
    'nav.expand-all': nav.expandAll,
    // Bound to the INTENDED state, never a blind toggle: a stale Recent "Add"
    // picked after the page was pinned must not remove the pin.
    'fav.add-page': () => { if (here.page && !here.pinned) here.fav!.toggle(here.page.href) },
    'fav.remove-page': () => { if (here.page && here.pinned) here.fav!.toggle(here.page.href) },
  }
}

/** Commands whose availability depends on live client state. Everything not
 *  named here is available whenever the registry lists it. */
export function useCommandAvailable(): (id: string) => boolean {
  const nav = useNavGroupState()
  const here = useThisPage()
  return useCallback((id: string) => {
    if (id === 'nav.collapse-all') return nav.groupCount >= 2 && nav.canCollapse
    if (id === 'nav.expand-all') return nav.groupCount >= 2 && nav.canExpand
    if (id === 'fav.add-page') return !!here.page && !here.pinned
    if (id === 'fav.remove-page') return !!here.page && here.pinned
    return true
  }, [nav.groupCount, nav.canCollapse, nav.canExpand, here.page, here.pinned])
}
