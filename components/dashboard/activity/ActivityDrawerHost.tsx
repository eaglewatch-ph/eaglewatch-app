'use client'

// components/dashboard/activity/ActivityDrawerHost.tsx
// Sticky right-edge "Activity" tab + the Recent Activity drawer.
// Mounted in app/dashboard/admin/layout.tsx so it's available on every
// admin page. The badge counts realtime movement/guard-request events
// that arrived after mount (same semantics as ActivityNudgePill).
//
// The drawer (Radix Sheet + the activity list) is code-split through LazyDialog:
// this host sits in the admin layout, so a static import put Radix in First Load
// JS on every admin route. ActivityDrawer runs its open side-effects in an effect
// on the `open` prop, which also fires on its first (already-open) mount. The tab is
// no Radix trigger, so focus returns to it through LazyDialog's restoreFocus. Do NOT import ActivityDrawer statically
// here — a test guards it.

import { useState } from 'react'
import { Activity } from 'lucide-react'
import { useRealtimeNewCount } from '@/lib/hooks/useRealtimeNewCount'
import { LazyDialog } from '@/components/ui/lazy-dialog'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

// Module-level so the lazy component keeps a stable identity across renders.
const loadDrawer = () => import('./ActivityDrawer').then((m) => ({ default: m.ActivityDrawer }))

export function ActivityDrawerHost({ userId }: { userId: string }) {
  const [open, setOpen] = useState(false)
  const { count, reset } = useRealtimeNewCount()

  return (
    <>
      <button
        type="button"
        aria-label={
          count > 0
            ? `Recent activity — ${count} new event${count === 1 ? '' : 's'}`
            : 'Recent activity'
        }
        aria-expanded={open}
        onClick={() => setOpen(true)}
        // Both axes: below `md` the vertical "Activity" label is hidden, which
        // leaves a 28px-wide rail tab — the width is the axis that misses here,
        // so TAP_MD alone would not fix it.
        className={cn(
          TAP_ICON_MD,
          // Below md: a round button stacked ABOVE the QuickCreateFab (fixed right-4, h-14, bottom max(1rem, safe-area)) with a 1.25rem gap, so the
          // two never overlap. md+: the right-edge rail, unchanged.
          'fixed right-4 bottom-[calc(max(1rem,env(safe-area-inset-bottom))+4.75rem)] md:right-0 md:bottom-auto md:top-1/2 md:-translate-y-1/2 z-40 flex flex-col items-center justify-center gap-1.5 rounded-full border border-gray-200 bg-white p-2.5 shadow-md md:rounded-l-lg md:rounded-r-none md:border-r-0 md:px-1.5 md:py-2.5 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 transition-colors',
        )}
      >
        <Activity className="h-4 w-4 text-gray-500" aria-hidden />
        <span
          className="hidden md:block text-[10px] font-semibold uppercase tracking-wide text-gray-500"
          style={{ writingMode: 'vertical-rl' }}
        >
          Activity
        </span>
        {count > 0 && (
          <span
            className="rounded-full bg-blue-600 text-white text-[10px] font-bold px-1 min-w-[16px] text-center leading-4"
            aria-hidden
          >
            {count > 9 ? '9+' : count}
          </span>
        )}
      </button>
      <LazyDialog
        open={open}
        load={loadDrawer}
        role="dialog"
        label="Recent activity"
        onDismiss={() => setOpen(false)}
        renderProps={({ restoreFocus }) => ({
          open, onOpenChange: setOpen, newCount: count, onSeen: reset, userId,
          onCloseAutoFocus: (e: Event) => { e.preventDefault(); restoreFocus() },
        })}
      />
    </>
  )
}
