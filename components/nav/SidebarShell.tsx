'use client'

import { useEffect, useRef } from 'react'
import { usePathname } from 'next/navigation'
import { TAP_ICON } from '@/lib/ui/tap-target'
import { revealInScroller } from '@/lib/ui/reveal-in-scroller'
import { isTopFocusTrap, useFocusTrap } from '@/lib/use-focus-trap'
import { MOBILE_NAV_DRAWER_ID, useMobileNav } from './MobileNavContext'

interface Props {
  children: React.ReactNode
}

/**
 * Backdrop + drawer/static sidebar.
 *
 * The phone top bar used to live here too, stacked above the bell bar inside
 * `<main>`. It is now a single bar rendered by the dashboard layout, and the
 * hamburger that opens this drawer is `MobileNavTrigger` — see
 * `MobileNavContext` for why the open bit moved out of this component.
 * While open (phones), the drawer is a modal dialog: focus trap, Escape, focus
 * back to the hamburger.
 */
export default function SidebarShell({ children }: Props) {
  const { open, setOpen, triggerRef } = useMobileNav()
  const drawerRef = useRef<HTMLDivElement>(null)

  // While open on a phone the drawer is a modal: Tab stays inside it.
  useFocusTrap(open, drawerRef)

  // Focus back to the hamburger on close. The trap restores "whatever was
  // focused when it opened", but iOS Safari doesn't focus a tapped button, so
  // that is often <body>. Only when focus would otherwise be lost (on <body> or
  // inside the closing drawer), so a route change that focused the page is
  // left alone.
  const wasOpen = useRef(false)
  useEffect(() => {
    if (wasOpen.current && !open) {
      const a = document.activeElement
      if (!a || a === document.body || drawerRef.current?.contains(a)) triggerRef.current?.focus()
    }
    wasOpen.current = open
  }, [open, triggerRef])

  // Show the page you're on: the list keeps its scroll and starts at the top,
  // so a page low in it (the Security Assistant group is last) meant a long
  // scroll every time. On landing, on every navigation (Cmd-K, a link in the
  // page) and when the phone drawer opens, bring the current link into view —
  // or its group's header when that group is collapsed. A list that already
  // shows it is left alone, so clicking a visible link never jumps the list.
  // Favourites sit at the top. A list that already shows the current link is
  // left alone (so clicking a visible link whose page is also a favourite never
  // jumps it); when it does not, an ACTIVE favourite row is revealed in
  // preference to the group link (it sits at the top, so the list stays there
  // and still shows the page you're on). A drawer that OPENS onto favourites
  // with none lit starts at the top rather than scrolling past them to the
  // group link.
  const pathname = usePathname()
  // Only a closed->open transition counts as an opening: the route change that
  // closes the drawer renders once more with open still true.
  const wasDrawerOpen = useRef(false)
  useEffect(() => {
    const justOpened = open && !wasDrawerOpen.current
    wasDrawerOpen.current = open
    const nav = drawerRef.current?.querySelector('nav')
    if (!nav) return
    const favourites = nav.querySelector('[data-favourites]')
    const activeFavourite = favourites?.querySelector('[data-active]')
    if (!activeFavourite && favourites && justOpened) { nav.scrollTop = 0; return }
    const current = nav.querySelector('[aria-current="page"]') ?? nav.querySelector('[data-nav-active]')
    if (current) {
      const box = nav.getBoundingClientRect()
      const el = current.getBoundingClientRect()
      if (el.top >= box.top && el.bottom <= box.bottom) return
    }
    const target = activeFavourite ?? current
    if (target) revealInScroller(nav, target)
  }, [open, pathname])

  useEffect(() => {
    if (!open) return
    // Escape closes the drawer only when it's the top layer (not under the
    // shortcut help dialog) and nothing inside already handled the key (the
    // account menu closes itself first).
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !e.defaultPrevented && isTopFocusTrap(drawerRef.current)) setOpen(false)
    }
    document.addEventListener('keydown', onKey)
    // Rotating or resizing a tablet past md turns the drawer into the static
    // sidebar; don't leave a stale modal state (and body scroll lock) behind.
    const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(min-width: 768px)') : null
    const onWide = (ev: { matches: boolean }) => { if (ev.matches) setOpen(false) }
    mq?.addEventListener('change', onWide)
    return () => {
      document.removeEventListener('keydown', onKey)
      mq?.removeEventListener('change', onWide)
    }
  }, [open, setOpen])

  return (
    <>
      {/* Backdrop */}
      {/* tap-ok: full-screen `inset-0` — already the largest target on the page. */}
      {open && (
        <button
          type="button"
          aria-label="Close navigation"
          onClick={() => setOpen(false)}
          className="md:hidden fixed inset-0 z-40 bg-black/40"
        />
      )}

      {/* Drawer / static sidebar */}
      <div
        id={MOBILE_NAV_DRAWER_ID}
        ref={drawerRef}
        {...(open ? { role: 'dialog', 'aria-modal': true, 'aria-label': 'Navigation' } : {})}
        className={`fixed md:sticky top-0 md:top-0 inset-y-0 left-0 z-50 md:z-40 bg-white h-dvh md:h-auto md:self-start flex-shrink-0 transition-transform duration-200 ease-out md:transition-none ${
          open ? 'translate-x-0' : '-translate-x-full md:translate-x-0'
        }`}
      >
        {/* Close button — visible only on mobile when open.
            At 44px square it reaches further into the sidebar's own header, so
            Sidebar reserves `pr-14` there below md to keep the signed-in
            name from truncating underneath it. */}
        {open && (
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label="Close navigation"
            className={`md:hidden absolute top-3 right-3 z-10 inline-flex items-center justify-center p-1.5 rounded-lg hover:bg-gray-100 text-gray-600 ${TAP_ICON}`}
          >
            <svg width="18" height="18" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        )}
        {children}
      </div>
    </>
  )
}
