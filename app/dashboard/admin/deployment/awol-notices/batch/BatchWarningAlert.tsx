'use client'

import { TriangleAlert } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'

/** A side read that could not be made while the rest of the page is fine (same look as Active's "Couldn't check" line): says what is missing, with Retry. */
export function BatchWarningAlert({ children }: { children: React.ReactNode }) {
  const safeRefresh = useSafeRefresh()
  return (
    <Alert className="flex flex-wrap items-center gap-3 border-warning-border bg-warning-surface text-warning-fg-strong">
      <TriangleAlert aria-hidden="true" />
      <AlertDescription className="min-w-0 flex-1 break-words text-warning-fg-strong">{children}</AlertDescription>
      <Button type="button" variant="outline" className={TAP_MD} onClick={() => void safeRefresh()}>
        Retry
      </Button>
    </Alert>
  )
}
