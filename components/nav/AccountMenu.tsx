'use client'

// components/nav/AccountMenu.tsx
//
// The "Account ▾" disclosure on the sidebar's name block. It replaced the old
// footer strip (Settings / Keyboard shortcuts / Sign out), which took space on
// every page for actions used rarely and kept Sign out one mis-tap from the nav.
// Spec: docs/superpowers/specs/2026-10-02-sidebar-account-menu-design.md §3.1.
//
// Built on <details>/<summary> so it works BEFORE hydration: the panel (and
// its sign-out <form>) is server-rendered, a closed <details> hides it, and a
// tap on <summary> opens it natively. Once hydrated, React owns `open`: the
// summary click is preventDefault-ed, and Escape / outside click / focus
// leaving / route change close it. No radix (keeps it out of the guard/SA
// bundle; see AdminNotificationBellClient).
//
// From md up the panel floats over the top of the nav. In the phone drawer it
// renders inline (pushes the nav down), so it can never sit under the drawer's
// close button. Escape is stopped here, so the drawer's own Escape
// (SidebarShell) waits for the next press.
//
// Identity gate (Guard Guide Part A, owner decision 2026-11-11): the name, email, role badges and the
// impersonation target are the identity of `userId`, and a page shell the service worker cached for one
// account can be opened by another on a shared phone. So they render only while the session cookie, read
// now, names `userId` (useSessionOwnerState, the hook every offline gate uses). Server HTML and the first
// client render carry a placeholder; another account, an unreadable cookie or a sign-out in progress keep
// them hidden. Sign out, settings and the impersonation Stop form never depend on it.

import { useEffect, useRef, useState } from 'react'
import { usePathname } from 'next/navigation'
import { Bell, ChevronDown, Eye, Keyboard, Monitor } from 'lucide-react'
import RoleBadge from '@/components/master-lists/RoleBadge'
import { useOpenShortcutsHelp } from '@/components/shortcuts/ShortcutsContext'
import { useSingleKeyShortcutsEnabled } from '@/components/shortcuts/SingleKeyShortcuts'
import { TAP } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useSessionOwnerState } from '@/lib/offline/use-session-owner'
import type { UserRole } from '@/types/auth'
import { useMobileNav } from './MobileNavContext'
import MenuLink from './MenuLink'
import SignOutMenuItem from './SignOutMenuItem'

type Props = {
  userId: string
  name: string
  email: string | null
  /** displayRoles() output: [0] is the primary badge on the summary. */
  roles: UserRole[]
  /** Set while an admin is viewing as someone else. `stop` is the
   *  stopImpersonation server action, passed by reference from the Sidebar
   *  server component (a 'use server' module cannot be imported here). */
  impersonation: { targetName: string; stop: () => Promise<void> } | null
}

const ITEM = cn(
  'flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm text-gray-700 hover:bg-gray-100 focus-visible:bg-gray-100',
  TAP,
)

/** Everything focusable in the panel, in DOM order, minus what CSS hides (the
 *  desktop-only Keyboard shortcuts item below md). */
function panelFocusables(panel: HTMLElement | null): HTMLElement[] {
  if (!panel) return []
  return Array.from(panel.querySelectorAll<HTMLElement>('a[href], button')).filter(
    (el) => window.getComputedStyle(el).display !== 'none',
  )
}

export default function AccountMenu({ userId, name, email, roles, impersonation }: Props) {
  const [open, setOpen] = useState(false)
  const owner = useSessionOwnerState(userId)
  const identity: 'pending' | 'shown' | 'hidden' = owner === 'open' ? 'shown' : owner === 'pending' ? 'pending' : 'hidden'
  const shown = identity === 'shown'
  const focusFirstOnOpen = useRef(false)
  const detailsRef = useRef<HTMLDetailsElement>(null)
  const summaryRef = useRef<HTMLElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const openHelp = useOpenShortcutsHelp()
  // '?' is a character key: the menu item is the way in while single-key shortcuts are off.
  const singleKey = useSingleKeyShortcutsEnabled()
  const pathname = usePathname()
  // A same-page link (only the query changes) never trips the drawer's own
  // close-on-pathname-change, so the links close the phone drawer themselves.
  // The default context is a no-op, so desktop / no provider is unaffected.
  const { setOpen: setDrawerOpen } = useMobileNav()
  // Bumped each time the menu closes so SignOutMenuItem (which stays mounted in
  // the closed <details>) remounts and drops a stale "You have N reports" prompt.
  const [signOutKey, setSignOutKey] = useState(0)
  const wasOpen = useRef(false)
  useEffect(() => {
    if (wasOpen.current && !open) setSignOutKey((k) => k + 1)
    wasOpen.current = open
  }, [open])

  function close(restoreFocus: boolean) {
    setOpen(false)
    if (restoreFocus) summaryRef.current?.focus()
  }

  // Tapped open before hydration finished: adopt the browser's state.
  useEffect(() => {
    if (detailsRef.current?.open) setOpen(true)
  }, [])

  useEffect(() => {
    if (!open || !focusFirstOnOpen.current) return
    focusFirstOnOpen.current = false
    panelFocusables(panelRef.current)[0]?.focus()
  }, [open])

  // A navigation closes it (links also close on click; this covers back/forward).
  // Only on a CHANGE: on mount this would run after the adopt-effect above and
  // undo a pre-hydration opening.
  const lastPath = useRef(pathname)
  useEffect(() => {
    if (lastPath.current === pathname) return
    lastPath.current = pathname
    setOpen(false)
  }, [pathname])

  // Close on a press outside, or when focus moves outside (Tab past the last
  // item, or Shift+Tab off the summary). Safari doesn't focus a tapped button,
  // which is why the press listener is separate from the focus one. It listens
  // for pointerdown, not mousedown: a tap on a non-interactive area on iPad
  // fires no mouse events, so a mousedown listener never closed the popover.
  useEffect(() => {
    if (!open) return
    const outside = (t: EventTarget | null) => !detailsRef.current?.contains(t as Node)
    const onDown = (e: PointerEvent) => { if (outside(e.target)) setOpen(false) }
    const onFocus = (e: FocusEvent) => { if (outside(e.target)) setOpen(false) }
    // Escape with focus OUTSIDE the <details> (Safari doesn't focus a tapped
    // summary, so focus is often on <body> or elsewhere in the drawer). Events
    // inside are handled by onKeyDown below. CAPTURE phase on purpose: the phone
    // drawer's bubble-phase document listener was registered earlier and would
    // otherwise run first and close the whole drawer; preventDefault here makes
    // its !defaultPrevented gate leave it open. No stopPropagation.
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || !outside(e.target)) return
      e.preventDefault()
      close(true)
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('focusin', onFocus)
    document.addEventListener('keydown', onEscape, true)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('focusin', onFocus)
      document.removeEventListener('keydown', onEscape, true)
    }
  }, [open])

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Escape' && open) {
      // Stop here: the phone drawer closes on a document-level Escape, and
      // the first Escape should close only this menu.
      e.preventDefault()
      e.stopPropagation()
      close(true)
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    if (!open) {
      if (e.key === 'ArrowDown' && e.target === summaryRef.current) {
        e.preventDefault()
        focusFirstOnOpen.current = true
        setOpen(true)
      }
      return
    }
    const list = panelFocusables(panelRef.current)
    if (list.length === 0) return
    e.preventDefault()
    const i = list.indexOf(document.activeElement as HTMLElement)
    const go = (n: number) => list[(n + list.length) % list.length]?.focus()
    if (e.key === 'ArrowDown') go(i + 1)
    else if (e.key === 'ArrowUp') go(i < 0 ? list.length - 1 : i - 1)
    else if (e.key === 'Home') go(0)
    else go(list.length - 1)
  }

  function openShortcuts() {
    // Focus the summary BEFORE the help screen mounts: its focus trap returns
    // focus to whatever was focused when it opened, and this item is about to
    // be hidden.
    close(true)
    openHelp()
  }

  return (
    <details
      ref={detailsRef}
      data-account-menu=""
      data-account-identity={identity}
      open={open}
      // The browser may have opened it before hydration (see the effect above).
      suppressHydrationWarning
      onKeyDown={onKeyDown}
      className="relative"
    >
      <summary
        ref={summaryRef}
        onClick={(e) => {
          e.preventDefault()
          if (open) close(false)
          else setOpen(true)
        }}
        className={cn(
          '-mx-2 flex w-[calc(100%+1rem)] cursor-pointer list-none items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-gray-100 [&::-webkit-details-marker]:hidden',
          TAP,
        )}
      >
        <span className="min-w-0 flex-1">
          {shown ? (
            <span className="block truncate text-sm font-medium text-gray-900">{name}</span>
          ) : identity === 'pending' ? (
            <span className="block h-5 w-32 max-w-full animate-pulse rounded bg-gray-200" aria-hidden="true" />
          ) : null}
          <span className="mt-0.5 flex items-center gap-1 text-xs text-gray-500">
            Account
            <ChevronDown className={cn('h-3 w-3 transition-transform', open && 'rotate-180')} aria-hidden="true" />
            {impersonation && shown && (
              <>
                <span className="h-2 w-2 rounded-full bg-amber-500" aria-hidden="true" />
                <span className="sr-only">(viewing as {impersonation.targetName})</span>
              </>
            )}
          </span>
        </span>
        {shown && roles[0] && <RoleBadge role={roles[0]} />}
      </summary>

      <div
        ref={panelRef}
        data-account-panel=""
        className="mt-1 max-h-[60dvh] overflow-y-auto rounded-lg border border-gray-200 bg-white py-1 md:absolute md:max-h-none md:overflow-visible md:left-0 md:right-0 md:top-full md:z-50 md:shadow-lg"
      >
        {shown && (
          <div className="border-b border-gray-100 px-3 pb-2 pt-1">
            <p className="truncate text-sm font-medium text-gray-900">{name}</p>
            {email && <p className="truncate text-xs text-gray-500">{email}</p>}
            {roles.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1">
                {roles.map((r) => <RoleBadge key={r} role={r} />)}
              </div>
            )}
          </div>
        )}
        <div className="px-1 pt-1">
          {impersonation && (
            <form action={impersonation.stop}>
              <button
                data-account-item=""
                type="submit"
                className={cn(ITEM, 'bg-amber-50 text-amber-950 hover:bg-amber-100 focus-visible:bg-amber-100')}
              >
                <Eye className="h-5 w-5 flex-shrink-0 text-amber-700" aria-hidden="true" />
                <span className="flex-1 text-left">Viewing as {shown ? impersonation.targetName : 'another account'} — Stop</span>
              </button>
            </form>
          )}
          <MenuLink data-account-item="" href="/dashboard/settings?section=display" onClick={() => { setOpen(false); setDrawerOpen(false) }} className={ITEM}>
            <Monitor className="h-5 w-5 flex-shrink-0 text-gray-400" aria-hidden="true" />
            Display settings
          </MenuLink>
          <MenuLink data-account-item="" href="/dashboard/settings?section=notifications" onClick={() => { setOpen(false); setDrawerOpen(false) }} className={ITEM}>
            <Bell className="h-5 w-5 flex-shrink-0 text-gray-400" aria-hidden="true" />
            Notification settings
          </MenuLink>
          <button
            data-account-item=""
            type="button"
            aria-keyshortcuts={singleKey ? '?' : undefined}
            onClick={openShortcuts}
            className={cn(ITEM, 'hidden md:flex')}
          >
            <Keyboard className="h-5 w-5 flex-shrink-0 text-gray-400" aria-hidden="true" />
            <span className="flex-1 text-left">Keyboard shortcuts</span>
            {singleKey && <kbd className="rounded bg-gray-100 px-1.5 font-mono text-xs text-gray-500">?</kbd>}
          </button>
          <hr className="my-1 border-gray-100" />
          <SignOutMenuItem key={signOutKey} userId={userId} />
        </div>
      </div>
    </details>
  )
}
