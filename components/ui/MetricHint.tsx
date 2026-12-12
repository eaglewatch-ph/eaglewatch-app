// components/ui/MetricHint.tsx
'use client'
import { Info } from 'lucide-react'
import { cn } from '@/lib/utils'
import { TAP_SLOP_MD } from '@/lib/ui/tap-target'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'

/**
 * The ⓘ beside a KPI tile's label: a plain-language "what does this actually
 * count" note, for the metrics whose names don't carry their own definition.
 *
 * Shared rather than page-local because the definitional traps it exists for
 * are not unique to the Experience page — the Manhour, Deployment Statistics
 * and Crosscheck strips all carry metrics whose exclusions live only in a
 * small grey sublabel. Adopt it by passing `paragraphs`; the hints themselves
 * belong to the page that owns the metric, never to this component.
 *
 * Popover, NOT Tooltip, for two reasons: (1) `app/dashboard/layout.tsx`
 * deliberately does not mount a TooltipProviderShell, so every <Tooltip> site
 * has to bring its own provider; and (2) a Radix tooltip opens on hover/focus
 * only — it never opens on a tap, which would leave these explanations
 * unreachable on the phones this dashboard is read from.
 *
 * The trigger is a <button>, so a tile carrying a hint must not also be a
 * whole-tile <Link> — button-inside-anchor is invalid HTML and the anchor
 * swallows the click. `Tile`'s props enforce that at compile time (same rule
 * its sparkline already follows).
 */
export function MetricHint({
  label, paragraphs,
}: {
  /** The tile's own label — titles the popover and names the trigger. */
  label: string
  /** One string per paragraph; plain data, so this crosses the
   *  server→client boundary safely. */
  paragraphs: string[]
}) {
  if (paragraphs.length === 0) return null
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          // Every KPI row renders several of these; a bare "More info" would
          // be indistinguishable in a screen-reader's control list (WCAG
          // 2.4.4), so the accessible name carries the metric.
          aria-label={`What "${label}" counts`}
          // `align-middle` + a left margin, because this renders inside the
          // label's own text run (see Tile) — it has to sit on the baseline
          // like a word, not as a flex sibling.
          // 44px hit slop below md (not TAP_MD's min-h: this sits in a heading's text run).
          className={cn('ml-1 inline-flex shrink-0 items-center rounded align-middle text-gray-400 transition hover:text-gray-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500', TAP_SLOP_MD)}
        >
          <Info aria-hidden className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 space-y-2 p-3">
        <p className="text-xs font-semibold text-gray-900">{label}</p>
        {paragraphs.map((p, i) => (
          <p key={i} className="text-xs leading-relaxed text-gray-600">{p}</p>
        ))}
      </PopoverContent>
    </Popover>
  )
}
