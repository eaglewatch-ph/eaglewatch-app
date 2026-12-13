// components/admin/profile/ServiceAwardsCard.tsx
// Display-only "Service awards" card body for the guard profile's Employment
// tab — sibling of PriorEmploymentCard (same visual language: no card chrome
// of its own, a quiet empty state, no internal fetch/loading state since the
// parent page.tsx awaits + degrades the read before render).
'use client'

import { cn } from '@/lib/utils'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { MILESTONE_TIERS, tierAllowsCertificate } from '@/app/dashboard/admin/human-resources/experience/tiers'
import { AwardStamp } from '@/components/experience/AwardStamp'
import { AwardCertificateLink } from '@/components/experience/AwardCertificateLink'
import type { ServiceAwardRow } from '@/lib/experience/types'

const tierBadge = (years: number) => MILESTONE_TIERS.find(t => t.years === years)?.badge ?? 'bg-muted text-foreground'
const tierLabel = (years: number) => MILESTONE_TIERS.find(t => t.years === years)?.label ?? `${years}-year`

const STATUS_LABEL: Record<string, string> = {
  prepared: 'Prepared',
  awarded: 'Awarded',
  skipped: 'Skipped',
}

const STATUS_TONE: Record<string, StatusTone> = {
  prepared: 'warning',
  awarded: 'success',
  skipped: 'neutral',
}

export default function ServiceAwardsCard({
  rows, employeeName,
}: {
  rows: ServiceAwardRow[]
  employeeName?: string
}) {
  if (rows.length === 0) {
    return <p className="text-sm text-muted-foreground">No service-milestone awards on file yet.</p>
  }

  return (
    <ul className="space-y-2">
      {rows.map(r => (
        <li key={r.id} className="rounded border p-3 text-sm">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              <span className={cn('inline-flex h-6 items-center rounded-full px-2 text-xs font-semibold', tierBadge(r.milestoneYears))}>
                {tierLabel(r.milestoneYears)}
              </span>
              <span className="text-xs text-muted-foreground tabular-nums">{r.anniversaryDate}</span>
            </div>
            <StatusChip tone={STATUS_TONE[r.status] ?? 'neutral'}>
              {STATUS_LABEL[r.status] ?? r.status}
            </StatusChip>
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-2 flex-wrap">
            <AwardStamp t={r.latest} />
            {r.status === 'awarded' && tierAllowsCertificate(r.milestoneYears) && (
              <AwardCertificateLink awardId={r.id} subjectName={employeeName} />
            )}
          </div>
        </li>
      ))}
    </ul>
  )
}
