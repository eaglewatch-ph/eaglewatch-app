'use client'
import type { ReactNode } from 'react'
import { ScrollHintRow } from '@/components/ui/ScrollHintRow'

/**
 * Horizontal scroller for a joined segmented control (shadcn `ToggleGroup`).
 *
 * Such a control must not wrap — its items share borders and only the first and last
 * are rounded — so its min-content width is its FULL width. On a stats page that width
 * does not just clip: it propagates up through every auto-sized grid track (a bare
 * `grid` stack sizes its implicit column to min-content), so one 400 px switcher pushed
 * the whole document to 533 px on a 390 px phone. `grid-cols-1` on the stack grids is
 * one half of the fix; this is the other — content that genuinely cannot shrink has to
 * scroll in place instead of widening its ancestors.
 *
 * `min-w-0` is what lets the flex item shrink below its content; ScrollHintRow then
 * shows a "Scroll →" hint (phones only) while there is more to the right.
 */
export function SegmentedScroller({ children }: { children: ReactNode }) {
  return (
    <div className="min-w-0 max-w-full">
      <ScrollHintRow>{children}</ScrollHintRow>
    </div>
  )
}
