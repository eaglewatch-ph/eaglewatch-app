'use client'
// components/admin/deployment-stats/CoverageChip.tsx
// ONE caveat chip per chart card or table row (U2), from the coverage registry
// (lib/deployment-stats/coverage.ts) via coverageChipModel: the worst quality across `metricKeys`
// (sheet-only before partial before caveat-only) plus a count when more than one distinct caveat
// remains ("Caveat ·2"). Its popover (tap, Enter/Space) lists every caveat with ALL the metric names
// it covers, where the numbers come from and the note. Renders nothing when no metric has a caveat.
import { useState } from 'react'
import { coverageChipModel } from '@/lib/deployment-stats/chart-view'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { StatusChip } from '@/components/ui/status-chip'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export function CoverageChip({ metricKeys, className }: { metricKeys: string[]; className?: string }) {
  const [open, setOpen] = useState(false)
  const model = coverageChipModel(metricKeys)
  if (!model) return null

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {/* The BUTTON is the 44px touch target (TAP_MD); the pill inside keeps its small look. */}
        <button
          type="button"
          className={cn('group inline-flex cursor-pointer items-center whitespace-nowrap rounded-full outline-none', TAP_MD, className)}
          aria-label={model.ariaLabel}
          aria-expanded={open}
        >
          {/* Sheet-only = a quiet neutral chip; a partial / caveated metric = the warning chip. */}
          <StatusChip
            tone={model.quality === 'sheet_only' ? 'neutral' : 'warning'}
            icon="attention"
            className="whitespace-nowrap group-hover:brightness-95 group-focus-visible:ring-2 group-focus-visible:ring-ring"
          >
            {model.label}
          </StatusChip>
        </button>
      </PopoverTrigger>
      <PopoverContent className="max-h-[70dvh] w-80 overflow-y-auto text-sm" align="start">
        <ul className="space-y-3">
          {model.caveats.map((c) => (
            <li key={`${c.quality}::${c.note ?? ''}`}>
              <p className="font-medium text-foreground">{c.metrics.map((m) => m.label).join(', ')}</p>
              <p className="text-xs text-muted-foreground">{c.qualityLabel}</p>
              {c.sources.map((src) => (
                <p key={src} className="mt-1 text-foreground">{src}</p>
              ))}
              {c.note && <p className="mt-1.5 text-muted-foreground">{c.note}</p>}
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  )
}
