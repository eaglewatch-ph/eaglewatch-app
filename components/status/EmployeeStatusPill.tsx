import type { ReactNode } from 'react'
import { STATUS_LABELS } from '@/lib/employees'
import { statusPillColors, statusPillDefinition } from '@/lib/status-pill-colors'

// The one soft status pill used everywhere an employee status or movement type
// is shown as a badge: a light tinted background, an 8px colour dot, muted text.
// Replaces the old MovementChip (loud uppercase), roster StatusBadge (full-width
// saturated block), the masterlist StatusPill, and statusPillClass.
//
// Colours come from `lib/status-pill-colors.ts` — never pass a colour in.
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
  const colors = statusPillColors(status)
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
      className={`${layout} items-center gap-1.5 rounded-full font-medium ${wrapCls} ${sizeCls} ${colors.bg} ${colors.text}`}
      title={tooltip}
    >
      <span className={`w-2 h-2 rounded-full flex-shrink-0 ${colors.dot}`} aria-hidden="true" />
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
