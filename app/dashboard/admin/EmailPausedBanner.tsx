'use client'
import Link from 'next/link'
import { useTransition } from 'react'
import { setEmailPaused } from './notifications/settings/actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export function EmailPausedBanner({ until, canResume }: { until: string | null; canResume: boolean }) {
  const [pending, start] = useTransition()
  const untilLabel = until
    ? formatPhtDateTime(new Date(until), 'medium')
    : null
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-amber-300 bg-amber-100 px-4 py-2 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
      <span aria-hidden>⚠</span>
      <span className="font-medium" suppressHydrationWarning>
        All outbound emails are paused{untilLabel ? ` until ${untilLabel}` : ''}. In-app alerts still work.
      </span>
      <Link href="/dashboard/admin/notifications/settings" className={cn(TAP_MD, 'inline-flex items-center underline underline-offset-2')}>Manage</Link>
      {canResume && (
        <button
          disabled={pending}
          onClick={() => start(async () => {
            const r = await setEmailPaused({ paused: false })
            if (r?.error) console.error('[EmailPausedBanner] resume failed:', r.error)
          })}
          className={cn(TAP_MD, 'rounded border border-amber-400 bg-white/70 px-2 py-0.5 font-medium hover:bg-white disabled:opacity-50 dark:bg-transparent')}
        >
          {pending ? 'Resuming…' : 'Resume emails'}
        </button>
      )}
    </div>
  )
}
