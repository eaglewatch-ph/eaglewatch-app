'use client'

// Thin client shell that wraps server-rendered content with pull-to-refresh.
// Used by server pages that want pull-to-refresh without converting the page
// to 'use client'. Accepts only `children` — no function props — so it is safe
// across the RSC boundary (server-rendered JSX can be passed as children to a
// client component).
import PullToRefresh from '@/components/admin/queue-page/PullToRefresh'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import type { ReactNode } from 'react'

export function PullToRefreshShell({ children }: { children: ReactNode }) {
  const safeRefresh = useSafeRefresh()
  return <PullToRefresh onRefresh={async () => { await safeRefresh() }}>{children}</PullToRefresh>
}
