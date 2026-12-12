'use client'

// components/nav/MobileNavContext.tsx
//
// Owns the "is the mobile nav drawer open" bit for the dashboard shell.
//
// Why a context and not `useState` inside `SidebarShell`: the shell used to
// render its own `<header>` on phones (hamburger + "Eaglewatch"), stacked
// ABOVE a second bar inside `<main>` that carries the offline queue badge and
// the notification bell — ~108px of chrome before any content. The two bars
// are now one, and that one bar has to live in the main column so it stays
// right-aligned inside it from `md` up. That puts the hamburger in a different
// subtree from the drawer it opens, so the open bit is lifted here.
//
// Rendering the bar twice (once per breakpoint) was the alternative and is
// wrong: the bell is a server-loaded widget with a live realtime subscription,
// so a second instance means a second DB read and a duplicate channel.

import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { usePathname } from 'next/navigation'
import { TAP_ICON } from '@/lib/ui/tap-target'
import { lockBodyScroll } from '@/lib/ui/body-scroll-lock'

/** The id on the drawer element, so the trigger can `aria-controls` it. */
export const MOBILE_NAV_DRAWER_ID = 'mobile-nav-drawer'

interface MobileNavState {
  open: boolean
  setOpen: (open: boolean) => void
  /** The hamburger, so the drawer can return focus to it on close. */
  triggerRef: React.RefObject<HTMLButtonElement | null>
}

const MobileNavCtx = createContext<MobileNavState>({
  open: false,
  setOpen: () => {},
  triggerRef: { current: null },
})

export function useMobileNav(): MobileNavState {
  return useContext(MobileNavCtx)
}

export function MobileNavProvider({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const pathname = usePathname()

  // Close the mobile drawer whenever the route changes.
  useEffect(() => { setOpen(false) }, [pathname])

  // Prevent body scroll while the drawer is open on mobile.
  useEffect(() => {
    if (!open) return
    return lockBodyScroll()
  }, [open])

  const value = useMemo(() => ({ open, setOpen, triggerRef }), [open])

  return <MobileNavCtx.Provider value={value}>{children}</MobileNavCtx.Provider>
}

/**
 * The hamburger. Lives in the shell's single top bar and disappears from `md`
 * up, where the sidebar is static and carries the wordmark itself.
 */
export function MobileNavTrigger() {
  const { open, setOpen, triggerRef } = useMobileNav()

  return (
    <button
      ref={triggerRef}
      type="button"
      onClick={() => setOpen(true)}
      aria-label="Open navigation"
      aria-expanded={open}
      aria-controls={MOBILE_NAV_DRAWER_ID}
      className={`md:hidden -ml-1 inline-flex items-center justify-center p-2 rounded-lg hover:bg-gray-100 text-gray-700 ${TAP_ICON}`}
    >
      <svg width="22" height="22" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h16" />
      </svg>
    </button>
  )
}
