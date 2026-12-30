'use client'

import { useCallback, useEffect, useState, useTransition } from 'react'
import { Button } from '@/components/ui/button'
import { failedText } from '@/lib/ui/failure-text'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/**
 * "Check again" on the waiting screen. The server decides: the refresh goes through middleware, which sends an account that is now
 * active off /pending (to the dashboard), and a signed-out one to the sign-in. Still here after it = still waiting.
 * One more check each time the person comes back to the tab; no polling.
 */
export default function CheckAgain() {
  // Silent: there is no Toaster outside /dashboard, so an unreachable server is said here instead.
  const safeRefresh = useSafeRefresh()
  const [isPending, startTransition] = useTransition()
  // The transition starts only once the server probe answers (up to 4s): the probe is part of "checking" too.
  const [probing, setProbing] = useState(false)
  const busy = probing || isPending
  const [result, setResult] = useState<'waiting' | 'failed' | null>(null)

  const check = useCallback(async () => {
    setResult(null)
    setProbing(true)
    const outcome = await safeRefresh({ silent: true, startTransition })
    setProbing(false)
    if (outcome === 'refreshed') setResult('waiting')
    else if (outcome === 'unreachable') setResult('failed')
  }, [safeRefresh])

  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === 'visible') void check() }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [check])

  return (
    <div className="mb-4">
      <Button type="button" variant="outline" className={cn(TAP_MD, 'w-full')} disabled={busy} onClick={() => { void check() }}>
        {busy ? 'Checking…' : 'Check again'}
      </Button>
      <p role="status" className="mt-2 text-xs text-muted-foreground">
        {busy ? '' : result === 'waiting' ? 'Still waiting for an admin.' : result === 'failed' ? failedText('Check') : ''}
      </p>
    </div>
  )
}
