// components/admin/queue-page/RecountFailedAlert.tsx
//
// Shown by every bulk confirm dialog when its commit-time recount rejects. The dialog fails CLOSED: its Confirm
// stays disabled (a stale captured count could sit under the typed-count threshold while the real selection is
// over it) until Retry re-runs the recount and succeeds.

'use client'

import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function RecountFailedAlert({ onRetry }: { onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-red-600">
      <span>Couldn&apos;t recount the selection — try again.</span>
      <Button type="button" variant="outline" onClick={onRetry} className={TAP_MD}>Retry</Button>
    </div>
  )
}
