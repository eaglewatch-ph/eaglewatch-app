// components/reports/RatingAnchorsPopover.tsx
'use client'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** "What do the numbers mean?" — the ten written anchors for one 1–10 scale. */
export default function RatingAnchorsPopover({ label, anchors }: { label: string; anchors: readonly string[] }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className={cn(TAP_MD, 'inline-flex items-center rounded px-1.5 text-xs font-medium text-blue-700 hover:underline')}
          aria-label={`What the ${label} numbers mean`}>
          What do the numbers mean?
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[320px] p-3">
        <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-500">{label}</p>
        <ol className="grid gap-1 text-sm text-gray-800">
          {anchors.map((a, i) => (
            <li key={i} className="grid grid-cols-[1.75rem_1fr] gap-1">
              <span className="font-semibold tabular-nums text-gray-500">{i + 1}</span>
              <span>{a}</span>
            </li>
          ))}
        </ol>
      </PopoverContent>
    </Popover>
  )
}
