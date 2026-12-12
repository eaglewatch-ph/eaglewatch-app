'use client'

import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/**
 * An inline "click to filter the caseload" link. Used for the filer name and
 * the detachment name in table rows and the case-drawer header. Stops click
 * propagation so it never also triggers the surrounding row's open-drawer
 * handler. (Must NOT be nested inside a <button> — e.g. the card view roots are
 * buttons, so those show plain text instead.)
 */
export function FilterLink({ onPick, title, children }: {
  onPick: () => void
  title?: string
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={(e) => { e.stopPropagation(); onPick() }}
      className={cn(TAP_MD, 'text-left text-indigo-600 hover:underline focus:outline-none focus:ring-1 focus:ring-indigo-400 rounded-sm')}
    >
      {children}
    </button>
  )
}

/**
 * A "view the uploaded file in a new tab" link (guard's explanation hard copy).
 * Stops propagation so it never also opens the row's drawer. Safe inside a table
 * cell / drawer body; NOT inside a <button> (card roots) — show plain text there.
 */
export function AttachmentLink({ url, label = 'View ↗' }: { url: string; label?: string }) {
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
      className={cn(TAP_MD, 'inline-flex items-center md:inline text-indigo-600 hover:underline focus:outline-none focus:ring-1 focus:ring-indigo-400 rounded-sm')}
    >
      {label}
    </a>
  )
}
