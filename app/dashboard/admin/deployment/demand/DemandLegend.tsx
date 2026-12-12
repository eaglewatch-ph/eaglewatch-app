'use client'
import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { Panel } from '@/components/ui/panel'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

// One plain line per group / column of the grid. Replaces the hover-only header tooltips (a phone or a keyboard cannot hover).
// The Expired 201 breakdown per region stays on its header, as a popover.
const LINES: { term: string; text: string }[] = [
  { term: 'On Duty Guards', text: 'Guards on duty today. "(+N incoming)" are guards with an issued assignment order who are not on duty yet; they are never added to the count.' },
  { term: 'Required Manpower', text: 'Guards the detachment needs: Reg DS and Reg NS are the regular day and night posts, Aug DS and Aug NS the extra (augmentation) day and night posts, Total is the four added up. On a pooled row (a main with its sub-detachments) press the Reg figure to see each site.' },
  { term: 'Lacking / On day-off', text: 'On duty minus the regular guards required. Negative (red) means guards are lacking; positive (green) means guards are on day-off. A pooled row nets out augmentation (on duty minus what is needed today, augmentation included); rows from before pooling do not.' },
  { term: 'Required Reliever', text: 'Required: for each site, the busiest day of the week for regular day posts plus the busiest day for regular night posts, divided by the work-rest ratio, added up across a pooled row (so it can differ from the Reg DS and Reg NS shown for the selected day); rows from before pooling instead use the stored required regular guards divided by the row\'s ratio. DOW Red: the week\'s day-of-week reductions divided by the ratio, which count toward reliever supply on rest days. Total: Required minus DOW Red, rounded down, never below zero. Lacking: relievers still short (red when above zero).' },
  { term: 'MDDBDO', text: 'Mean days between day-offs: Required Regular / (Actual Relievers + (DOW Reduction / Work-Rest Ratio)). Lower is better. Green: at or under the work-rest ratio. Amber: up to 0.5 above it. Red: more than 0.5 above it. Section and grand totals show the average of the rows.' },
  { term: 'Pending Out', text: 'Guards not on duty, by status. INT for interview, OJT for on-the-job training, SL sick leave, EL emergency leave, VL vacation leave, 201 on 201 completion leave, TRG on training leave, P/M paternity or maternity leave, RTB under investigation, SUSP suspended, AWOL absent without leave, OTH new guard, reserve, floating, quarantine, on lockdown, no transportation or on educational leave (a guard with an issued assignment order is counted as incoming, not in OTH).' },
  { term: 'Tags', text: 'Flags on guards: P.Res pending resignation, T.Req transfer request, Inc. incomplete, Exp.201 expired 201 files (NBI, police or barangay clearance). Press the info button on Exp.201 for the breakdown.' },
  { term: 'Subtotals', text: 'Each region\'s subtotal and the grand total count every row, including rows hidden on this computer.' },
]

/** "What the columns mean": a disclosure button and, when open, a Panel with one plain line per group or column. */
export default function DemandLegend() {
  const [open, setOpen] = useState(false)
  return (
    <div className="space-y-3">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-md text-sm font-medium text-link hover:underline')}
      >
        <ChevronDown className={cn('size-4 transition-transform', !open && '-rotate-90')} aria-hidden="true" />
        What the columns mean
      </button>
      {open && (
        <Panel as="div" className="text-sm">
          <dl className="space-y-2">
            {LINES.map((l) => (
              <div key={l.term}>
                <dt className="inline font-semibold">{l.term}: </dt>
                <dd className="inline text-muted-foreground">{l.text}</dd>
              </div>
            ))}
          </dl>
        </Panel>
      )}
    </div>
  )
}
