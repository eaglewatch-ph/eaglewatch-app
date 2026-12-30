// components/post-proposals/PostBulkBar.tsx — what can be done to the ticked
// rows of the post grid. Every action is one reducer action in the editor.
'use client'

import { useState } from 'react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Button } from '@/components/ui/button'
import { DaysActivePopover } from '@/components/ui/DaysActivePopover'
import { Textarea } from '@/components/ui/textarea'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { DetachmentArea } from '@/lib/detachment-areas/types'
import type { Weekday } from '@/lib/post-proposals/types'
import { AreaField } from './ProposalRow'

const rowsText = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

export function PostBulkBar({
  count, newCount, liveCount, backCount, siteHoursCount, areas, disabled, onDeactivate, onDuplicate, onSetDays, onSetArea, onUseSiteHours, onClear,
}: {
  /** Ticked rows; `newCount` of them are new rows, `liveCount` existing posts not already being deactivated and `backCount` posts coming back. */
  count: number; newCount: number; liveCount: number; backCount: number
  /** Ticked rows with hours of their own that may go back to the site's. */
  siteHoursCount: number
  areas: DetachmentArea[]
  disabled: boolean
  onDeactivate: (note: string) => void
  onDuplicate: () => void
  onSetDays: (days: Weekday[]) => void
  onSetArea: (areaId: string | null, areaName: string | null) => void
  onUseSiteHours: () => void
  onClear: () => void
}) {
  const [panel, setPanel] = useState<'days' | 'area' | null>(null)
  const [days, setDays] = useState<Weekday[]>([])
  const [area, setArea] = useState<{ id: string | null; name: string | null }>({ id: null, name: null })
  const [confirming, setConfirming] = useState(false)
  const [note, setNote] = useState('')
  const editable = newCount + liveCount + backCount
  const off = disabled || editable === 0
  const button = (label: string, onClick: () => void, none = false) => (
    <Button type="button" variant="outline" size="sm" className={TAP_MD} disabled={off || none} onClick={onClick}>{label}</Button>
  )

  return (
    <div role="group" aria-label="Selected posts" className="space-y-2 px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-foreground">{count} selected</span>
        {button('Deactivate', () => { setNote(''); setConfirming(true) }, newCount + liveCount === 0)}
        {button('Duplicate', onDuplicate)}
        {button('Set days', () => setPanel(p => (p === 'days' ? null : 'days')))}
        {button('Set area', () => setPanel(p => (p === 'area' ? null : 'area')))}
        {button('Use site hours', onUseSiteHours, siteHoursCount === 0)}
        <Button type="button" variant="ghost" size="sm" className={TAP_MD} onClick={onClear}>Clear</Button>
      </div>
      {panel && !off && (
        <div className="flex flex-wrap items-start gap-2">
          {panel === 'days'
            ? <DaysActivePopover value={days} onChange={next => setDays(next as Weekday[])} />
            : <AreaField areaId={area.id} areaName={area.name} areas={areas} onCommit={(id, name) => setArea({ id, name })} />}
          <Button
            type="button" size="sm" className={TAP_MD} disabled={panel === 'days' && days.length === 0}
            onClick={() => { if (panel === 'days') onSetDays(days); else onSetArea(area.id, area.name); setPanel(null) }}
          >
            Apply to selected
          </Button>
        </div>
      )}
      <ConfirmActionDialog
        open={confirming} onOpenChange={setConfirming}
        title={liveCount ? `Deactivate ${rowsText(liveCount, 'post')}?` : `Remove ${rowsText(newCount, 'new row')}?`}
        description={[
          liveCount ? `${rowsText(liveCount, 'post')} will be deactivated.` : '',
          newCount ? `${rowsText(newCount, 'new row')} will be removed, not deactivated.` : '',
          backCount ? `${rowsText(backCount, 'post')} coming back will be left as ${backCount === 1 ? 'it is' : 'they are'}.` : '',
        ].filter(Boolean).join(' ')}
        confirmLabel={liveCount ? 'Deactivate' : 'Remove'} confirmVariant="destructive"
        confirmDisabled={liveCount > 0 && note.trim() === ''}
        onConfirm={() => { setConfirming(false); onDeactivate(note.trim()) }}
      >
        {liveCount > 0 && (
          <label className="block text-xs text-muted-foreground">
            Reason (required, the same for every post)
            <Textarea value={note} onChange={e => setNote(e.target.value)} rows={2} className="mt-1" />
          </label>
        )}
      </ConfirmActionDialog>
    </div>
  )
}
