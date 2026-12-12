// components/admin/profile/ServiceAwardsCard.tsx
// Display-only "Service awards" card body for the guard profile's Employment
// tab — sibling of PriorEmploymentCard (same visual language: no card chrome
// of its own, a quiet empty state, no internal fetch/loading state since the
// parent page.tsx awaits + degrades the read before render).
'use client'

import { cn } from '@/lib/utils'
import { MILESTONE_TIERS, tierAllowsCertificate } from '@/app/dashboard/admin/human-resources/experience/tiers'
import { AwardStamp } from '@/components/experience/AwardStamp'
import { AwardCertificateLink } from '@/components/experience/AwardCertificateLink'
import type { ServiceAwardRow } from '@/lib/experience/types'

const tierBadge = (years: number) => MILESTONE_TIERS.find(t => t.years === years)?.badge ?? 'bg-gray-100 text-gray-700'
const tierLabel = (years: number) => MILESTONE_TIERS.find(t => t.years === years)?.label ?? `${years}-year`

const STATUS_LABEL: Record<string, string> = {
  prepared: 'Prepared',
  awarded: 'Awarded',
  skipped: 'Skipped',
}

const STATUS_BADGE: Record<string, string> = {
  prepared: 'bg-amber-50 text-amber-700 border border-amber-200',
  awarded: 'bg-emerald-50 text-emerald-700 border border-emerald-200',
  skipped: 'bg-gray-100 text-gray-500 border border-gray-200',
}

export default function ServiceAwardsCard({
  rows, employeeName,
}: {
  rows: ServiceAwardRow[]
  employeeName?: string
}) {
  if (rows.length === 0) {
    return <p className="text-sm text-gray-500">No service-milestone awards on file yet.</p>
  }

  return (
    <ul className="space-y-2">
      {rows.map(r => (
        <li key={r.id} className="rounded border border-gray-200 p-3 text-sm">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              <span className={cn('inline-flex h-6 items-center rounded-full px-2 text-xs font-semibold', tierBadge(r.milestoneYears))}>
                {tierLabel(r.milestoneYears)}
              </span>
              <span className="text-xs text-gray-500 tabular-nums">{r.anniversaryDate}</span>
            </div>
            <span className={cn('inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium', STATUS_BADGE[r.status] ?? STATUS_BADGE.skipped)}>
              {STATUS_LABEL[r.status] ?? r.status}
            </span>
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
