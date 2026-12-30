'use client'

// The supervisors portal DMC's legend, behind a "?" button.
import type { ReactNode } from 'react'
import { CircleHelp } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'

const swatch = (className: string) => <span aria-hidden="true" className={`inline-block h-4 w-4 rounded border ${className}`} />
const mark = (text: string, className = '') => <span className={`font-semibold ${className}`}>{text}</span>

export default function SupervisorDmcLegend({ hasDar }: { hasDar: boolean }) {
  const items: [ReactNode, string][] = [
    [mark('1/2'), 'Filled: present out of authorized. Red when a finished shift is short, amber when over. Grey while the DAR is not submitted yet, or when present guards with no shift chosen could fill the day’s gaps (day and night added together)'],
    [swatch('bg-amber-50 border-amber-200'), 'Over authorized hours'],
    [swatch('bg-sky-50 border-sky-200'), 'Under authorized hours'],
    [swatch('bg-red-50 border-red-200'), 'Needs attention'],
    [swatch('bg-purple-50 border-purple-200'), 'Duplicate'],
    [<span key="dot" aria-hidden="true" className="inline-block h-1.5 w-1.5 rounded-full bg-green-500" />, 'Confirmed'],
    [mark('✎', 'text-purple-700'), 'Edited'],
    [mark('+'), 'Manually added'],
    [mark('D', 'text-blue-500'), 'Day-off'],
    [mark('Off', 'text-muted-foreground'), 'Not on the submitted DAR that day'],
    [mark('x', 'font-mono text-muted-foreground'), 'Not recorded'],
    [mark('DAR / SO / M'), 'Where the hours came from'],
    [mark('DS / NS', 'text-muted-foreground'), 'Worked the other shift that day'],
    ...(hasDar
      ? ([
        [swatch('border-2 border-amber-400'), '≠ amber ring: DAR and sound-off disagree'],
        [<span key="sug" className="font-mono italic text-muted-foreground">≈8.0</span>, 'Faded: sounded off, no DAR entry yet'],
      ] as [ReactNode, string][])
      : []),
  ]
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="What the colours mean"
          title="What the colours mean"
          className={`${TAP_ICON_MD} inline-flex items-center justify-center rounded-lg border bg-card p-1.5 text-foreground hover:bg-muted`}
        >
          <CircleHelp aria-hidden="true" className="size-5" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="max-h-[70dvh] w-80 overflow-y-auto">
        <h2 className="mb-2 text-sm font-semibold">What the colours mean</h2>
        <ul className="space-y-1.5 text-xs">
          {items.map(([icon, text]) => (
            <li key={text} className="flex items-center gap-2">
              <span className="flex w-16 shrink-0 justify-center text-center">{icon}</span>
              <span>{text}</span>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  )
}
