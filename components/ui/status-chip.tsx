import type { ReactNode } from 'react'
import { Check, Clock, Info, OctagonAlert, TriangleAlert, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

export type StatusTone = 'success' | 'warning' | 'danger' | 'info' | 'neutral'

/** The tone colours, shared with pills that need the chip look with their own layout (EmployeeStatusPill). */
export const STATUS_TONE_CLASS: Record<StatusTone, string> = {
  success: 'bg-success-bg text-success-fg',
  warning: 'bg-warning-bg text-warning-fg',
  danger: 'bg-danger-bg text-danger-fg',
  info: 'bg-info-bg text-info-fg',
  neutral: 'bg-muted text-muted-foreground',
}

export type StatusChipProps = {
  tone: StatusTone
  /** Warning only: 'waiting' (default, clock) or 'attention' (triangle: "Needs review", "Due soon"). */
  icon?: 'waiting' | 'attention'
  className?: string
  /** The status word, plus a number if it has one. */
  children: ReactNode
}

export function toneIcon(tone: StatusTone, icon: StatusChipProps['icon']): LucideIcon | null {
  switch (tone) {
    case 'success': return Check
    case 'warning': return icon === 'attention' ? TriangleAlert : Clock
    case 'danger': return OctagonAlert
    case 'info': return Info
    case 'neutral': return null
  }
}

/** A status word with its colour AND an icon (danger and warning cannot drop theirs), so it never rests on colour alone. */
export function StatusChip({ tone, icon, className, children }: StatusChipProps) {
  const Icon = toneIcon(tone, icon)
  return (
    <span className={cn('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium', STATUS_TONE_CLASS[tone], className)}>
      {Icon && <Icon className="size-3 shrink-0" aria-hidden="true" />}
      {children}
    </span>
  )
}
