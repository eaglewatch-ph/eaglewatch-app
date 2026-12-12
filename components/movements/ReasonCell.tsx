'use client'

// components/movements/ReasonCell.tsx
//
// Truncated reason/notes cell with a full-text Popover. Extracted from
// GuardMovementSection so shared movement components (Records, Tracker,
// Borrowed, queue configs, guard-request configs) can import it without
// pulling in the whole legacy section — that reverse dependency
// (components/movements/* importing a component defined inside
// GuardMovementSection.tsx, which itself imports from components/movements/*)
// was a circular import.

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { TAP_MD } from '@/lib/ui/tap-target'

export function ReasonCell({ text }: { text: string | null }) {
  if (!text || !text.trim()) {
    return <span className="text-xs text-gray-400">—</span>
  }
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={`text-left text-xs text-gray-600 max-w-[360px] line-clamp-2 hover:text-gray-900 hover:underline cursor-pointer ${TAP_MD}`}
        >
          {text}
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-80 max-h-[60dvh] overflow-y-auto">
        <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">Reason / Notes</div>
        <p className="text-sm text-gray-800 whitespace-pre-wrap break-words">{text}</p>
      </PopoverContent>
    </Popover>
  )
}
