'use client'

// components/nav/ShellTopBar.tsx
//
// The dashboard shell's ONE top bar.
//
// It used to be two: SidebarShell rendered its own `<header>` on phones
// (hamburger + wordmark) and `<main>` opened with a second bar carrying the
// offline queue badge and the notification bell — ~108px of chrome before any
// content. Now it is a single 48px bar, and from `md` up the hamburger and
// wordmark drop out so it reverts to exactly the right-aligned strip it was.
//
// 🚨 Do NOT "simplify" this by rendering one bar per breakpoint. The bell is
// server-loaded and holds a realtime subscription, so a second instance means a
// second DB read and a duplicate channel.

import Link from 'next/link'
import { Search } from 'lucide-react'
import QueuePendingBadge from '@/components/offline/QueuePendingBadge'
import { MobileNavTrigger } from '@/components/nav/MobileNavContext'
import { useOptionalCmdK } from '@/components/cmdk/CmdKProvider'
import { useQueuePending } from '@/lib/offline/use-queue-pending'
import { TAP, TAP_ICON } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

interface Props {
  /**
   * Whether `bell` will actually render something. AdminNotificationBellLoader
   * returns null for everyone who is not an admin, and a server component can't
   * tell this client component that from inside the element — hence the flag.
   */
  hasBell: boolean
  /** The (server-rendered) notification bell, already wrapped in its Suspense. */
  bell: React.ReactNode
}

export default function ShellTopBar({ hasBell, bell }: Props) {
  const { pending } = useQueuePending({ admittedOnly: true })
  // Null outside a provider (a stray render of the bar) — no button then. Every
  // role gets the same button, at every breakpoint: it is the one touch entry to
  // the palette (the admin-only strip under the bar is gone), and on desktop a
  // visible control beside the Ctrl/⌘ K shortcut. Rendered identically on server
  // and client — no platform sniffing here, so it can't mismatch on hydration.
  const cmdk = useOptionalCmdK()

  // Below `md` the bar always earns its place — it holds the hamburger, which
  // is the only way to the nav. From `md` up the sidebar is static, so with no
  // search button (no provider), no bell and an empty offline queue the bar has
  // no content at all and would render as a bare ~17px bordered strip. Hide it
  // in that case. Server and first client render agree (pending starts at 0, the
  // provider is a layout ancestor), so this can't mismatch on hydration; the
  // class simply drops once something queues.
  const emptyFromMdUp = !cmdk && !hasBell && pending === 0

  return (
    <header
      // `h-12` is load-bearing: SectionJumpBar and UsersTabs stick at `top-12`
      // directly underneath it on phones. Change one and the others must follow.
      //
      // Sticky below `md` only, which is where the hamburger bar was sticky
      // before; from `md` up it scrolls away as it did, so a page header that
      // pins at `md:top-0` still lands at the viewport top.
      className={cn(
        'sticky top-0 z-30 flex items-center gap-2 h-12 px-3 border-b bg-white',
        'md:static md:h-auto md:gap-3 md:px-4 md:py-2',
        emptyFromMdUp && 'md:hidden',
      )}
    >
      <MobileNavTrigger />
      {/* The wordmark reads as tappable, so it is: it goes home the way the
          logo in the sidebar header would if the sidebar were visible here. */}
      <Link
        href="/dashboard"
        className={`md:hidden inline-flex items-center rounded-lg px-1 text-sm font-bold text-gray-900 hover:bg-gray-100 ${TAP}`}
      >
        Eaglewatch
      </Link>
      <div className="ml-auto flex items-center gap-2 md:gap-3">
        {cmdk && (
          <button
            type="button"
            aria-label="Search"
            onClick={() => cmdk.requestOpen()}
            className={`inline-flex items-center justify-center rounded-lg p-2 text-gray-700 hover:bg-gray-100 ${TAP_ICON}`}
          >
            <Search className="h-5 w-5" aria-hidden="true" />
          </button>
        )}
        <QueuePendingBadge href="/offline" />
        {bell}
      </div>
    </header>
  )
}
