'use client'

// What can be done about one shift that does not match its order. Short: fill a guard or say the post was empty. Over: extra duty (it asks
// head office about the shift and changes no day), or send it up. Lowering a guard or marking one off is done on the day itself.
import { useState } from 'react'
import { ask, setEmptyPosts } from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { OpenItem } from '@/lib/timesheet/store-state'
import type { Shift } from '@/lib/timesheet/types'
import type { FullView } from '@/lib/timesheet/view'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { asReason, PressError, ReasonSelect, usePress, type Paint } from './press'

export default function ShiftDecision({ view, item, onStore, onFill }: {
  view: FullView
  item: OpenItem
  onStore: Paint
  onFill: (shift: Shift) => void
}) {
  const press = usePress(onStore)
  const [open, setOpen] = useState<'empty' | 'extra' | 'up' | null>(null)
  const [reason, setReason] = useState('')
  const [note, setNote] = useState('')
  const s = view.shifts.find((x) => x.date === item.date && x.shift === item.shift)
  if (!s || !view.canWrite || view.period?.status === 'checked') return null
  const { date, shift } = s
  const shown = { guards: s.taken, hours: Math.round((s.claimed + s.waiting) * 100) / 100 }
  /** Posts nobody stands on now. An "empty post" whose number no longer matches is sent again with this one; 0 removes it. */
  const posts = Math.max(0, s.orderedPosts - s.taken)
  const needsReason = open === 'extra' || (open === 'empty' && posts > 0)
  const ready = (!needsReason || !!reason) && (reason !== 'other' || !!note.trim())
  const start = (next: typeof open) => { setOpen(next); setReason(''); setNote('') }

  const send = () => {
    if (open === 'empty') {
      void press.run('empty-post', () => setEmptyPosts(view.id, view.halfStart, {
        date, shift, posts, reason: asReason(reason), note: note || null, shown, shownEmpty: s.emptySavedAt,
      }))
    } else {
      void press.run('ask-shift', () => ask(view.id, view.halfStart, {
        kind: open === 'extra' ? 'over_order' : 'sent_up', date, shift, reason: asReason(reason), note: note || undefined, shownShift: shown,
      }))
    }
  }
  const button = (label: string, onClick: () => void) => (
    <Button type="button" variant="outline" className={TAP_ALWAYS} disabled={press.busy} onClick={onClick}>{label}</Button>
  )
  return (
    <div className="space-y-2">
      {item.kind === 'shift_over' && (
        <p>
          {shown.hours} hours{s.orderedHours === null ? '' : `, ${s.orderedHours} ordered`}. Not counted until this is settled. Or open a day
          of this shift to lower its hours or mark it off.
        </p>
      )}
      {item.kind === 'shift_hours' && <p>Open a day of this shift and save its hours with a reason.</p>}
      <div className="flex flex-wrap gap-2">
        {item.kind === 'shift_short' && s.short > 0 && button('Fill a guard', () => onFill(shift))}
        {item.kind === 'shift_short' && button(posts > 0 ? 'Post was empty' : 'No post was empty', () => start('empty'))}
        {item.kind === 'shift_over' && button('Extra duty', () => start('extra'))}
        {item.kind !== 'shift_short' && view.level === 'sa' && button('Send to the head SA', () => start('up'))}
      </div>
      {open && (
        <div className="space-y-2">
          {(needsReason || open === 'up') && <ReasonSelect value={reason} onChange={setReason} />}
          {(needsReason || open === 'up') && (
            <label className="block space-y-1">
              <span className="block font-medium">Note{reason === 'other' ? '' : ' (optional)'}</span>
              <Input className={TAP_ALWAYS} maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
            </label>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" className={`${TAP_ALWAYS} h-auto whitespace-normal`} disabled={press.busy || !ready} onClick={send}>
              {press.busy ? 'Saving…'
                : open === 'empty' ? (posts > 0 ? `Save: ${posts} ${posts === 1 ? 'post' : 'posts'} empty` : 'Remove the empty post')
                : open === 'extra' ? 'Ask head office' : 'Send'}
            </Button>
            <Button type="button" variant="ghost" className={TAP_ALWAYS} onClick={() => setOpen(null)}>Cancel</Button>
          </div>
        </div>
      )}
      <PressError error={press.error} />
    </div>
  )
}
