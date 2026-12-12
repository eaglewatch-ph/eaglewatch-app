// components/arrival-soundoff/ArrivalStatusPill.tsx
//
// Presentational badge for a derived ArrivalStatus: the shared StatusChip (tone + its own icon) with the
// method suffix beside the label. Server-compatible (no 'use client'): plain-data prop, static markup.

import type { ArrivalStatus } from '@/lib/deployment-soundoff/arrival-status'
import { arrivalPillLabel } from '@/lib/deployment-soundoff/pill'
import { StatusChip } from '@/components/ui/status-chip'

type Props = {
  status: ArrivalStatus
  className?: string
}

export default function ArrivalStatusPill({ status, className }: Props) {
  const { label, tone, methodSuffix, title } = arrivalPillLabel(status)
  return (
    <span title={title} className="inline-flex">
      {/* a late arrival is "needs a look", not "waiting": the triangle, not the clock */}
      <StatusChip tone={tone} icon={status.state === 'confirmed' ? 'attention' : undefined} className={className}>
        {label}
        {methodSuffix && <span className="font-normal opacity-70">· {methodSuffix}</span>}
      </StatusChip>
    </span>
  )
}
