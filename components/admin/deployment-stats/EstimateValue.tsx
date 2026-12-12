'use client'
// components/admin/deployment-stats/EstimateValue.tsx
//
// An import-estimated number ("≈6.8") that explains itself. The roster import
// dates its changes to the import day, so the statistics spread them over the
// days since the previous import and mark the result ≈; this is the dotted-
// underlined number with the popover that says how much was filed and how much
// was spread, from which import (lib/deployment-stats/import-explain.ts).
//
// The tap + hover + keyboard behaviour (hover opens and a click pins, tap /
// Enter / Space toggle, Escape and an outside click close, focus rules) lives in
// InfoPopover, shared with every other statistics cell that used to explain
// itself through a bare `title`; this file only supplies the number and its text.

import type { EstimateExplanation } from '@/lib/deployment-stats/import-explain'
import { cn } from '@/lib/utils'
import { InfoPopover } from './InfoPopover'

export function EstimateValue({
  display,
  context,
  explanation,
  note,
  className,
}: {
  /** The formatted number, e.g. "≈6.8" — the visible, underlined text. */
  display: string
  /** What the number is, for the screen-reader name: "Total exits, Oct 28". */
  context: string
  explanation: EstimateExplanation
  /** An extra line under the sentence (e.g. where the number came from). */
  note?: string
  className?: string
}) {
  return (
    <InfoPopover
      trigger={display}
      label={`${display}, estimated (${context}) — show how it is made up`}
      contentLabel="How this estimate is made up"
      text={explanation.text}
      note={note}
      links={explanation.links}
      triggerClassName={cn(
        'inline-block px-1 -mx-1 tabular-nums underline decoration-dotted decoration-1 underline-offset-4 hover:bg-muted',
        className,
      )}
    />
  )
}
