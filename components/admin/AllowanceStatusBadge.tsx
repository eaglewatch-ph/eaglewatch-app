'use client'

import type { AllowanceStatus } from '@/lib/allowance/status-rule'
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip'

interface Props {
  status: AllowanceStatus
  tooltip?: string
  // 'dot' = small colored dot only (compact in list cells)
  // 'pill' = colored pill with text label (more visible inline)
  variant?: 'dot' | 'pill'
}

const STYLES: Record<AllowanceStatus, { bg: string; ring: string; label: string }> = {
  green:  { bg: 'bg-green-500',  ring: 'ring-green-200',  label: 'Healthy' },
  yellow: { bg: 'bg-amber-400',  ring: 'ring-amber-200',  label: 'Watch' },
  red:    { bg: 'bg-red-500',    ring: 'ring-red-200',    label: 'Off-target' },
  gray:   { bg: 'bg-gray-300',   ring: 'ring-gray-200',   label: 'No data' },
}

export default function AllowanceStatusBadge({ status, tooltip, variant = 'dot' }: Props) {
  const s = STYLES[status]
  const title = tooltip ?? s.label

  // Read-only status indicator: not a tab stop (would add hundreds of stops
  // in long lists). aria-label gives SR access; Radix Tooltip provides hover
  // and touch-press tooltips that title= can't.
  const trigger = variant === 'pill' ? (
    <span
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium text-white ${s.bg}`}
      aria-label={`Allowance status: ${s.label}`}
    >
      <span className="inline-block w-1.5 h-1.5 rounded-full bg-white/80" aria-hidden />
      {s.label}
    </span>
  ) : (
    <span
      className={`inline-block w-2.5 h-2.5 rounded-full ${s.bg} ring-2 ${s.ring}`}
      aria-label={`Allowance status: ${s.label}`}
      role="img"
    />
  )

  return (
    <Tooltip>
      <TooltipTrigger asChild>{trigger}</TooltipTrigger>
      <TooltipContent side="top">{title}</TooltipContent>
    </Tooltip>
  )
}
