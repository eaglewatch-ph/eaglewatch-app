'use client'

// The "Filled DS" / "Filled NS" row of the supervisors' portal DMC: present / authorized per day.
import { presentOnShift, presentWithNoShift, shiftFill, shiftGap, type ShiftFill } from '@/lib/dmc/supervisor-view'
import type { DmcDarHold, DmcDetachmentBlock } from '@/lib/dmc/cell-types'

const FILL_CLASS: Record<ShiftFill, string> = {
  short: 'text-danger-fg font-bold',
  over: 'text-warning-fg font-semibold',
  neutral: 'text-muted-foreground',
}

const HOLD_TEXT: Record<DmcDarHold, string> = {
  unsubmitted: 'DAR not submitted yet',
  unchecked: 'the daily report could not be checked',
}

/** `block` is the site BEFORE the search / filter: the count covers all its guards. */
export default function FilledShiftRow({ block, shift, dates }: { block: DmcDetachmentBlock; shift: 'DS' | 'NS'; dates: string[] }) {
  const key = shift === 'DS' ? 'ds' : 'ns'
  const otherKey = shift === 'DS' ? 'ns' : 'ds'
  return (
    <tr className="border-b border-border">
      <td className="px-3 py-1 text-xs italic text-muted-foreground sticky left-0 z-20 bg-card">Filled {shift}</td>
      {dates.map((d) => {
        // After a closed store's last day nothing is authorized: no figure.
        if (block.closedAfter && d > block.closedAfter) {
          return <td key={d} className="text-center py-1 text-xs text-muted-foreground" title="Store closed">·</td>
        }
        const present = presentOnShift(block.guards, d, shift)
        const authorized = block.filled?.hasAuthorization ? (block.authByDate[d]?.[key] ?? 0) : null
        const noShift = presentWithNoShift(block.guards, d)
        const otherGap = shiftGap(presentOnShift(block.guards, d, shift === 'DS' ? 'NS' : 'DS'), block.authByDate[d]?.[otherKey] ?? 0, block.filled?.finished[d]?.[otherKey] ?? false)
        const judged = authorized === null ? 'neutral' : shiftFill(present, authorized, block.filled?.finished[d]?.[key] ?? false, noShift.length, otherGap)
        const hold = judged === 'short' ? block.filled?.darHold?.[d] : undefined
        const fill = hold ? 'neutral' : judged
        // Short only because of the two gaps together: how many are missing, without saying on which shift.
        const shortText = (gap: number) => gap > noShift.length ? `short ${gap}` : `at least ${gap + otherGap - noShift.length} short across day and night`
        const counts = authorized === null
          ? `${present} present on ${shift}, no authorization on record`
          : `${present} present of ${authorized} authorized on ${shift}${
            hold ? `, ${HOLD_TEXT[hold]}` : fill === 'short' ? `, ${shortText(authorized - present)}` : fill === 'over' ? `, over ${present - authorized}` : ''}`
        // Names contain commas, so they are joined with ";" and come last.
        const sentence = noShift.length ? `${counts}, ${noShift.length} present with no shift chosen: ${noShift.join('; ')}` : counts
        return (
          <td key={d} data-fill={fill} title={sentence} className={`text-center py-1 text-xs tabular-nums tracking-tight ${FILL_CLASS[fill]}`}>
            <span aria-hidden="true">{authorized === null ? present : `${present}/${authorized}`}</span>
            <span className="sr-only">{sentence}</span>
          </td>
        )
      })}
      <td />
    </tr>
  )
}
