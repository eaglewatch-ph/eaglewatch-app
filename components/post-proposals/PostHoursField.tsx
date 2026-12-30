// components/post-proposals/PostHoursField.tsx — a post's duty hours, shared by
// the desktop row and the mobile card. Only the shift(s) the post works are
// shown; a blank pair means the post follows the site's shift hours.
'use client'

import { useEffect, useState } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { DetachmentDutyWindows } from '@/lib/detachment-areas/types'
import type { EditableProposalFields } from '@/lib/post-proposals/fields'

const toInputTime = (v: string | null): string => (v ? v.slice(0, 5) : '')
const fromInputTime = (v: string): string | null => (v ? `${v}:00` : null)
const LINK = 'rounded px-1 text-xs font-medium text-muted-foreground underline hover:text-foreground disabled:opacity-40'

type PairProps = {
  /** "DS" / "NS" beside the pair, only when the post works both. */
  tag: string | null
  label: string
  start: string | null; end: string | null
  siteStart: string | null; siteEnd: string | null
  /** A temporary post must carry its own hours. */
  required: boolean
  /** View only: the hours are text. */
  readOnly: boolean
  /** A write is running: the same controls, switched off. */
  disabled: boolean
  onCommit: (start: string | null, end: string | null) => void
}

function HoursPair({ tag, label, start, end, siteStart, siteEnd, required, readOnly, disabled, onCommit }: PairProps) {
  const own = !!(start || end)
  // The boxes hold what the proposal holds, never the site's hours: "Set own hours" writes those into it first.
  const baseStart = toInputTime(start)
  const baseEnd = toInputTime(end)
  const [open, setOpen] = useState(false)
  const [localStart, setLocalStart] = useState(baseStart)
  const [localEnd, setLocalEnd] = useState(baseEnd)
  // One effect per box: taking over a new start must not reset an end time being typed.
  useEffect(() => { setLocalStart(baseStart) }, [baseStart])
  useEffect(() => { setLocalEnd(baseEnd) }, [baseEnd])
  useEffect(() => { setOpen(false) }, [start, end])

  const commit = () => {
    if (localStart === baseStart && localEnd === baseEnd) return
    onCommit(fromInputTime(localStart), fromInputTime(localEnd)) // a half-filled pair too: the pair rule then blocks sending
  }
  // Own hours start as the site's pair, in the proposal at once; a site without both leaves the boxes empty.
  const setOwnHours = () => {
    if (siteStart && siteEnd) onCommit(fromInputTime(toInputTime(siteStart)), fromInputTime(toInputTime(siteEnd)))
    else setOpen(true)
  }

  const site = siteStart && siteEnd ? `${toInputTime(siteStart)}–${toInputTime(siteEnd)}` : null
  const showInputs = !readOnly && (own || required || open)

  return (
    <div className="flex flex-wrap items-center gap-1">
      {tag && <span className="text-xs font-medium text-muted-foreground">{tag}</span>}
      {showInputs ? (
        <>
          <input
            type="time" value={localStart} disabled={disabled} aria-label={`${label} start`}
            onChange={e => setLocalStart(e.target.value)} onBlur={commit}
            className={cn(TAP_MD, 'w-[6.5rem] rounded border border-input px-1 text-xs md:text-sm disabled:opacity-50')}
          />
          <span aria-hidden className="text-muted-foreground">–</span>
          <input
            type="time" value={localEnd} disabled={disabled} aria-label={`${label} end`}
            onChange={e => setLocalEnd(e.target.value)} onBlur={commit}
            className={cn(TAP_MD, 'w-[6.5rem] rounded border border-input px-1 text-xs md:text-sm disabled:opacity-50')}
          />
          {!required && (
            <button type="button" disabled={disabled} onClick={() => { setOpen(false); if (own) onCommit(null, null) }} className={cn(TAP_MD, LINK)}>
              Use site hours
            </button>
          )}
        </>
      ) : own ? (
        <span className="text-xs text-foreground">{toInputTime(start) || '?'}–{toInputTime(end) || '?'}</span>
      ) : (
        <>
          {required ? <span className="text-xs text-amber-700">No hours set</span>
            : site ? <span className="text-xs text-muted-foreground">Site hours {site}</span>
              : <span className="text-xs text-amber-700">No site hours set</span>}
          {!readOnly && (
            <button type="button" disabled={disabled} onClick={setOwnHours} className={cn(TAP_MD, LINK)}>Set own hours</button>
          )}
        </>
      )}
    </div>
  )
}

export function PostHoursField({
  fields: f, dutyWindows: w, readOnly, disabled, onCommit,
}: {
  fields: EditableProposalFields
  dutyWindows: DetachmentDutyWindows
  readOnly: boolean
  disabled: boolean
  onCommit: (patch: Partial<EditableProposalFields>) => void
}) {
  const both = f.shift_filter === 'BOTH'
  const required = f.post_type === 'temporary'
  return (
    <div className="flex flex-col gap-1">
      {f.shift_filter !== 'NS' && (
        <HoursPair
          tag={both ? 'DS' : null} label="Day-shift" start={f.ds_start} end={f.ds_end}
          siteStart={w.duty_ds_start} siteEnd={w.duty_ds_end} required={required} readOnly={readOnly} disabled={disabled}
          onCommit={(ds_start, ds_end) => onCommit({ ds_start, ds_end })}
        />
      )}
      {f.shift_filter !== 'DS' && (
        <HoursPair
          tag={both ? 'NS' : null} label="Night-shift" start={f.ns_start} end={f.ns_end}
          siteStart={w.duty_ns_start} siteEnd={w.duty_ns_end} required={required} readOnly={readOnly} disabled={disabled}
          onCommit={(ns_start, ns_end) => onCommit({ ns_start, ns_end })}
        />
      )}
    </div>
  )
}
