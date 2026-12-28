'use client'

import type { AllowanceStatus } from '@/lib/allowance/status-rule'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip'

interface Props {
  status: AllowanceStatus
  tooltip?: string
}

const STYLES: Record<AllowanceStatus, { tone: StatusTone; label: string }> = {
  green:  { tone: 'success', label: 'Healthy' },
  yellow: { tone: 'warning', label: 'Watch' },
  red:    { tone: 'danger',  label: 'Off-target' },
  gray:   { tone: 'neutral', label: 'No data' },
}

export default function AllowanceStatusBadge({ status, tooltip }: Props) {
  const s = STYLES[status]

  // Read-only status indicator: not a tab stop (would add hundreds of stops in long lists). The word is visible; the Radix
  // Tooltip adds the detail on hover and touch-press, which title= can't.
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex">
          <StatusChip tone={s.tone} icon="attention">{s.label}</StatusChip>
        </span>
      </TooltipTrigger>
      <TooltipContent side="top">{tooltip ?? s.label}</TooltipContent>
    </Tooltip>
  )
}
