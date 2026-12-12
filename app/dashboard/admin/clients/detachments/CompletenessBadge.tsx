'use client'
import { useRef, useState } from 'react'
import Link from 'next/link'
import { ChevronDown } from 'lucide-react'
import { completenessMeta } from '@/lib/detachments/remediation'
import type { MissingFieldItem } from '@/lib/detachments/remediation-targets'
import { requestFocusField } from '@/lib/detachments/focus-field'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const WARN = 'rounded px-1.5 py-0.5 text-xs font-semibold bg-amber-100 text-amber-800 whitespace-nowrap'

/**
 * `missing` is optional: list pages pass only `score` and get the plain badge. The
 * detachment page also passes the missing-field list, which turns the warn badge
 * into a button that opens it.
 */
export default function CompletenessBadge({
  score, className = '', missing,
}: { score: number; className?: string; missing?: MissingFieldItem[] }) {
  const { pct, tone } = completenessMeta(score)
  const [open, setOpen] = useState(false)
  const jumped = useRef(false)

  if (tone === 'ok') {
    return (
      <span
        className={`inline-flex items-center gap-1 text-xs font-medium text-emerald-600 whitespace-nowrap ${className}`}
        title="All tracked fields present"
      >
        <span aria-hidden>✓</span> Complete
      </span>
    )
  }
  if (!missing || missing.length === 0) {
    return (
      <span
        className={`inline-flex items-center gap-1 ${WARN} ${className}`}
        title="Some tracked fields are missing — open to fix"
      >
        {pct}% complete
      </span>
    )
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title="Show the missing fields"
          className={cn(TAP_MD, 'inline-flex items-center gap-1 hover:bg-amber-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500', WARN, className)}
        >
          {pct}% complete
          <ChevronDown aria-hidden className="h-3 w-3" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-72 p-3"
        // After choosing a field, focus belongs to that field — not back on the badge.
        onCloseAutoFocus={(e) => { if (jumped.current) { e.preventDefault(); jumped.current = false } }}
      >
        <p className="text-xs font-semibold text-gray-900">Missing fields ({missing.length})</p>
        <ul className="mt-2 space-y-0.5">
          {missing.map((m) => (
            <li key={m.key}>
              {m.kind === 'form' ? (
                <button
                  type="button"
                  onClick={() => {
                    jumped.current = true
                    setOpen(false)
                    // Let the popover unmount first so it cannot take focus back.
                    window.setTimeout(() => requestFocusField({ tab: m.tab, field: m.field }), 0)
                  }}
                  className={cn(TAP_MD, 'inline-flex w-full items-center rounded px-1 text-left text-sm text-blue-700 hover:bg-blue-50 hover:underline')}
                >
                  {m.label}
                </button>
              ) : (
                <Link
                  href={m.href}
                  className={cn(TAP_MD, 'inline-flex w-full items-center rounded px-1 text-sm text-blue-700 hover:bg-blue-50 hover:underline')}
                >
                  {m.label} &rarr;
                </Link>
              )}
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  )
}
