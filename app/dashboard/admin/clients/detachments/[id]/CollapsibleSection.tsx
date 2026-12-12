import type { ReactNode } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** A native disclosure. Closed content stays in the DOM (never unmounted), so anything inside the detachment form
 *  is still posted. `defaultOpen` only sets the initial state — React does not reset a user's toggle on refresh. */
export default function CollapsibleSection({ title, summary, defaultOpen = false, id, children }: {
  title: ReactNode; summary?: ReactNode; defaultOpen?: boolean; id?: string; children: ReactNode
}) {
  return (
    <details id={id} open={defaultOpen} className="group overflow-hidden rounded-xl border border-gray-200 bg-white">
      <summary className={cn(TAP_MD, 'flex cursor-pointer list-none items-center justify-between gap-3 border-gray-200 bg-gray-50 px-4 py-2.5 text-sm group-open:border-b [&::-webkit-details-marker]:hidden')}>
        <span className="flex items-center gap-2 font-semibold text-gray-700">
          <span aria-hidden className="text-gray-400 transition-transform group-open:rotate-90">▸</span>{title}
        </span>
        {summary ? <span className="text-right text-xs text-gray-500">{summary}</span> : null}
      </summary>
      {children}
    </details>
  )
}
