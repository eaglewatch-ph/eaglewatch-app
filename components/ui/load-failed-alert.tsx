'use client'

import { OctagonAlert } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'

/** A list or panel whose read failed. Never an EmptyState (that would say "0 results" for a list that did not load). `what` completes "Couldn't load …" ("the document list"); `error` replaces that whole sentence when "check your connection" would be wrong (signed out); Retry re-reads the page unless `onRetry` is given. */
export function LoadFailedAlert({ what, onRetry, error }: { what: string; onRetry?: () => void; error?: string }) {
  const safeRefresh = useSafeRefresh()
  return (
    <Alert variant="destructive" className="flex flex-wrap items-center gap-3">
      <OctagonAlert aria-hidden="true" />
      <AlertDescription className="min-w-0 flex-1 break-words text-danger-fg">
        {error ?? <>Couldn&apos;t load {what}. Check your connection and try again.</>}
      </AlertDescription>
      <Button type="button" variant="outline" className={TAP_MD} onClick={() => (onRetry ? onRetry() : void safeRefresh())}>
        Retry
      </Button>
    </Alert>
  )
}
