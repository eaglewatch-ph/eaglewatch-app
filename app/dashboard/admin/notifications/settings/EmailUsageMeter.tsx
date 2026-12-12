import Link from 'next/link'
import { Panel } from '@/components/ui/panel'
import { Progress } from '@/components/ui/progress'
import { StatusChip } from '@/components/ui/status-chip'
import { holdPoints, type EmailDailyUsage } from '@/lib/notifications/email-daily-usage'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

// How much of today's email allowance is used (Resend's quota resets at 00:00 UTC = 8:00 AM PHT every day, a fixed time, so the
// "resets" text is a constant rather than a rendered timestamp). `usage` null = the count could not be read.
export function EmailUsageMeter({ usage }: { usage: EmailDailyUsage | null }) {
  if (!usage) {
    return (
      <Panel title="Emails today" className="mb-4">
        <p className="text-sm text-muted-foreground">The email count is unavailable right now. Email keeps sending as normal.</p>
      </Panel>
    )
  }
  const { sent, limit, held, quotaFailures } = usage
  const points = holdPoints(limit)
  const pct = Math.min(100, Math.round((sent / limit) * 100))
  const holdingMedium = sent >= points.medium
  const holdingLow = sent >= points.low
  return (
    <Panel title="Emails today" className="mb-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <p className="text-sm font-medium">
          <span className="tabular-nums">{sent}</span> of <span className="tabular-nums">{limit}</span> used
        </p>
        <p className="text-xs text-muted-foreground">Resets every day at 8:00 AM</p>
      </div>
      <Progress
        value={pct}
        aria-label={`${sent} of ${limit} emails used today`}
        className="mt-2 bg-muted"
        indicatorClassName={cn(holdingMedium ? 'bg-danger-fg' : holdingLow ? 'bg-warning-fg' : 'bg-primary')}
      />
      <p className="mt-2 text-xs text-muted-foreground">
        From {points.low} emails, low-priority reminders are held. From {points.medium}, medium-priority ones are held too. Urgent
        and critical email always goes out.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {holdingMedium
          ? <StatusChip tone="danger">Holding low and medium</StatusChip>
          : holdingLow
            ? <StatusChip tone="warning" icon="attention">Holding low-priority reminders</StatusChip>
            : <StatusChip tone="success">Sending everything</StatusChip>}
        <Link
          href="/dashboard/admin/notifications/email-log?status=suppressed&reason=daily_reserve"
          className={cn(TAP_MD, 'inline-flex items-center text-xs text-link hover:underline')}
        >
          Held today: <span className="ml-1 tabular-nums">{held}</span>
        </Link>
        {quotaFailures > 0
          ? <StatusChip tone="danger">Refused by the email provider today: {quotaFailures}</StatusChip>
          : <span className="text-xs text-muted-foreground">Refused by the email provider today: 0</span>}
      </div>
    </Panel>
  )
}
