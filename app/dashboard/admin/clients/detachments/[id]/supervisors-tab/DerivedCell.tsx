'use client'
import { ReactNode } from 'react'
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'

interface Props {
  display: ReactNode
  tooltip: string
  onClickDrawer?: () => void
  className?: string
}

export default function DerivedCell({ display, tooltip, onClickDrawer, className }: Props) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onClickDrawer}
          className={cn(TAP_ICON_MD, `relative inline-flex items-baseline justify-end gap-0.5 cursor-help focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-1 rounded ${className ?? ''}`)}
          aria-label={tooltip}
        >
          {/* Explicit keys: `display` is often built server-side (e.g. the
              Supervisors roster, a Server Component) and passed down as a
              prop, which crosses the RSC boundary as a standalone element.
              Radix's asChild Slot clones this <button> and re-injects its
              own children array via cloneElement — a path that does not
              carry the "static JSX children" pre-validation these two nodes
              would otherwise get, so without a key React logs a spurious
              "Each child in a list should have a unique key prop" warning
              attributed to Primitive.button.SlotClone. */}
          <span key="derived-cell-display">{display}</span>
          <span key="derived-cell-icon" aria-hidden className="text-[9px] text-slate-400 align-super">ⓘ</span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" align="end">
        {tooltip}
      </TooltipContent>
    </Tooltip>
  )
}
