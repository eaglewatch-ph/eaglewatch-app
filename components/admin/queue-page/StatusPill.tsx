// components/admin/queue-page/StatusPill.tsx
'use client'

import type { ReactNode } from 'react'
import { STATUS_PILL_TONES, STATUS_PILL_DOT_TONES, STATUS_LABELS, STATUS_DEFINITIONS, type StatusTone } from './tokens'

type Props = {
  tone: StatusTone
  label?: string             // override; default = STATUS_LABELS[tone]
  /** Tooltip override; default = STATUS_DEFINITIONS[tone]. */
  definition?: string
  showDefinitionOnHover?: boolean
  size?: 'sm' | 'md'
  /**
   * Block layout: full-width pill that fills its parent cell with centered
   * text. Used in queue tables so every row's pill has the same length
   * regardless of label width. Default (`false`) gives the content-width
   * pill used by detail views, headers, and the View sheet.
   */
  block?: boolean
  /** Optional trailing content (e.g., a chevron from StatusInlineSelect). */
  children?: ReactNode
}

export default function StatusPill({
  tone,
  label,
  definition,
  showDefinitionOnHover = true,
  size = 'sm',
  block = false,
  children,
}: Props) {
  // Block pills get slightly more horizontal padding so the centered text
  // doesn't crowd against the rounded edges at narrow column widths.
  const sizeClass = block
    ? (size === 'md' ? 'text-sm px-3 py-1' : 'text-xs px-3 py-0.5')
    : (size === 'md' ? 'text-sm px-2.5 py-1' : 'text-xs px-2 py-0.5')
  const displayClass = block
    ? 'flex w-full justify-center rounded-full'
    : 'inline-flex rounded'
  return (
    <span
      className={`${displayClass} items-center gap-1.5 font-medium ${sizeClass} ${STATUS_PILL_TONES[tone]}`}
      title={definition ?? (showDefinitionOnHover ? STATUS_DEFINITIONS[tone] : undefined)}
    >
      <span className={`w-2 h-2 rounded-full flex-shrink-0 ${STATUS_PILL_DOT_TONES[tone]}`} aria-hidden="true" />
      <span>{label ?? STATUS_LABELS[tone]}</span>
      {children}
    </span>
  )
}
