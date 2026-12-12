import type { ReactNode } from 'react'
import { STATUS_LABELS } from '@/lib/employees'
import { statusPillDefinition } from '@/lib/status-pill-colors'
import { employeeStatusTone } from '@/lib/employee-status-tone'
import { STATUS_TONE_CLASS, toneIcon } from '@/components/ui/status-chip'
import { cn } from '@/lib/utils'

// The one status badge used everywhere an employee status or movement type is
// shown: the StatusChip look (one of five tones + an icon, so it never rests on
// colour alone) with the pill's own sizes, block / button / flag / wrap options.
//
// Tones come from `lib/employee-status-tone.ts` — never pass a colour in.
// Labels default to STATUS_LABELS; callers that need a movement-specific or
// compound label (e.g. "AWOL Unverified – From Sick Leave") pass `label`.

function defaultLabel(status: string): string {
  return (
    STATUS_LABELS[status as keyof typeof STATUS_LABELS] ??
    status.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase())
  )
}

export type EmployeeStatusPillProps = {
  status: string
  /** Override the displayed text (default = STATUS_LABELS[status]). */
  label?: string
  size?: 'sm' | 'md'
  /** Full-width, centred pill that fills its table cell (Supervisor roster). */
  block?: boolean
  /** Render a discipline-flag marker (⚑) after the label. */
  flagged?: boolean
  /** When set, the pill is a button (opens the movement modal on the roster). */
  onClick?: () => void
  title?: string
  /** Allow long compound labels (e.g. AWOL-from-X) to wrap instead of nowrap. */
  wrap?: boolean
  /** AWOL notice sequence number (1-4) to display as "(1st)"/"(2nd)"/"(3rd)"/"(4th)" on awol_notice_sent status. */
  noticeSequence?: number
  children?: ReactNode
}

export default function EmployeeStatusPill({
  status,
  label,
  size = 'sm',
  block = false,
  flagged = false,
  onClick,
  title,
  wrap = false,
  noticeSequence,
  children,
}: EmployeeStatusPillProps) {
  const tone = employeeStatusTone(status)
  const Icon = toneIcon(tone, undefined)
  const ORDINAL = ['', '1st', '2nd', '3rd', '4th'] as const
  const baseText = label ?? defaultLabel(status)
  const text = (status === 'awol_notice_sent' && noticeSequence && noticeSequence >= 1 && noticeSequence <= 4)
    ? `${baseText} (${ORDINAL[noticeSequence]})`
    : baseText
  // Default to the shared definition (AWOL ladder, holds, etc.); explicit
  // `title` wins. Undefined for self-explanatory statuses → no tooltip.
  const tooltip = title ?? statusPillDefinition(status)

  const sizeCls = size === 'md' ? 'text-sm px-3 py-1' : 'text-xs px-2.5 py-0.5'
  const layout = block ? 'flex w-full justify-start' : 'inline-flex'
  // `text-left` stops a wrapped multi-line label from inheriting the center
  // alignment of an ancestor (e.g. a wrapping <button>, whose UA default is
  // text-align:center) — which made tracker chips render centered.
  const wrapCls = wrap ? 'whitespace-normal text-left' : 'whitespace-nowrap'

  const pill = (
    <span
      className={cn(layout, 'items-center gap-1 rounded-full font-medium', wrapCls, sizeCls, STATUS_TONE_CLASS[tone])}
      title={tooltip}
    >
      {Icon && <Icon className={size === 'md' ? 'size-3.5 shrink-0' : 'size-3 shrink-0'} aria-hidden="true" />}
      {text}
      {children}
    </span>
  )

  const body = onClick ? (
    <button
      type="button"
      onClick={onClick}
      className={block ? 'block w-full cursor-pointer hover:opacity-80' : 'inline-flex cursor-pointer hover:opacity-80'}
    >
      {pill}
    </button>
  ) : (
    pill
  )

  if (!flagged) return body

  return (
    <span className="inline-flex items-center gap-1">
      {body}
      <span title="Has a flagged movement (discipline)" aria-label="flagged" className="text-red-600 text-xs leading-none">
        ⚑
      </span>
    </span>
  )
}
