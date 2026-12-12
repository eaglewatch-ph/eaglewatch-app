// components/post-proposals/ProposalCard.tsx — one mobile card (md:hidden
// list) for the proposal grid, tap-to-expand. Reuses the same field
// components as ProposalRow.tsx so the two surfaces can never drift on how a
// commit is built — only the layout differs (stacked here vs a <tr> there).
'use client'

import { memo, useState, type Dispatch } from 'react'
import { DaysActivePopover, formatDaysActive } from '@/components/ui/DaysActivePopover'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { DetachmentArea, DetachmentDutyWindows } from '@/lib/detachment-areas/types'
import type { CommandRole, PostType, ShiftFilter } from '@/lib/post-proposals/types'
import type { EditableProposalFields } from '@/lib/post-proposals/fields'
import type { EditorAction } from './editor-state'
import { editorActions } from './editor-state'
import type { EditorRow } from './ProposalEditor'
import { AreaField, CommittedTextField, DeactivateAction, KindChip, TimeRangeField } from './ProposalRow'

export type ProposalCardProps = {
  row: EditorRow
  areas: DetachmentArea[]
  dutyWindows: DetachmentDutyWindows
  readOnly: boolean
  dispatch: Dispatch<EditorAction>
}

function ProposalCardImpl({ row, areas, dutyWindows, readOnly, dispatch }: ProposalCardProps) {
  const [expanded, setExpanded] = useState(false)
  const f = row.fields
  const locked = readOnly || row.kind === 'deactivate'
  const cmdRoleLocked = f.command_role !== null

  const commit = (patch: Partial<EditableProposalFields>) => dispatch(editorActions.editRow(row.clientKey, patch))
  const commitArea = (areaId: string | null, areaName: string | null) => dispatch(editorActions.setArea(row.clientKey, areaId, areaName))
  const onDeactivate = (note: string) => dispatch(editorActions.markDeactivate(row.clientKey, note))
  const onRemove = () => dispatch(editorActions.removeRow(row.clientKey))

  return (
    <li
      id={`pcard-${row.clientKey}`}
      className={cn(
        'rounded-lg border bg-white',
        row.livePost ? 'border-l-2 border-l-zinc-300' : 'border-zinc-200',
        row.kind === 'deactivate' && 'bg-rose-50/40',
      )}
    >
      <button
        type="button"
        onClick={() => setExpanded(v => !v)}
        className={cn(TAP_MD, 'flex w-full items-center justify-between gap-2 px-3 py-3 text-left')}
        aria-expanded={expanded}
      >
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className={cn('font-mono text-sm font-semibold', row.kind === 'deactivate' && 'line-through text-zinc-400')}>
              {f.post_code || '(no code)'}
            </span>
            <KindChip kind={row.kind} />
          </div>
          <p className={cn('truncate text-sm text-zinc-600', row.kind === 'deactivate' && 'line-through')}>
            {f.post_name || '(unnamed post)'} · {f.shift_filter} · {formatDaysActive(f.days_active)}
          </p>
          {row.kind === 'deactivate' && row.item?.note && (
            <p className="mt-0.5 text-[11px] text-rose-700">Reason: {row.item.note}</p>
          )}
        </div>
        <span aria-hidden className="shrink-0 text-zinc-400">{expanded ? '▾' : '▸'}</span>
      </button>

      {expanded && (
        <div className="space-y-3 border-t border-zinc-100 px-3 py-3">
          <div className="grid grid-cols-2 gap-2">
            <label className="text-xs text-zinc-500">
              Code
              <CommittedTextField value={f.post_code} disabled={locked} onCommit={v => commit({ post_code: v })} className="mt-1" />
            </label>
            <label className="text-xs text-zinc-500">
              Name
              <CommittedTextField value={f.post_name} disabled={locked} onCommit={v => commit({ post_name: v })} className="mt-1" />
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <label className="text-xs text-zinc-500">
              Shift
              <select
                value={f.shift_filter} disabled={locked || cmdRoleLocked}
                onChange={e => commit({ shift_filter: e.target.value as ShiftFilter })}
                className={cn(TAP_SELECT_MD, 'mt-1 w-full rounded border border-zinc-300 px-1 text-sm')}
              >
                <option value="DS">DS</option><option value="NS">NS</option><option value="BOTH">BOTH</option>
              </select>
            </label>
            <label className="text-xs text-zinc-500">
              Type
              <select
                value={f.post_type} disabled={locked || cmdRoleLocked}
                onChange={e => commit({ post_type: e.target.value as PostType })}
                className={cn(TAP_SELECT_MD, 'mt-1 w-full rounded border border-zinc-300 px-1 text-sm')}
              >
                <option value="permanent">Permanent</option><option value="temporary">Temporary</option>
              </select>
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2">
            {/* min-w-0: a grid item's default min-width is its content, so
                without this the trigger below keeps its full intrinsic width —
                at 390px a six-day label ("Mon, Tue, Wed, Thu, Fri, Sat") came
                out 229px in a 162px column and painted under the Command role
                select beside it, losing the last two days. */}
            <div className="min-w-0 text-xs text-zinc-500">
              Days active
              <div className="mt-1">
                <DaysActivePopover className="w-full justify-between" value={f.days_active} disabled={locked} onChange={next => commit({ days_active: next as EditableProposalFields['days_active'] })} />
              </div>
            </div>
            <label className="text-xs text-zinc-500">
              Command role
              <select
                value={f.command_role ?? ''} disabled={locked}
                onChange={e => {
                  const v = (e.target.value || null) as CommandRole
                  const patch: Partial<EditableProposalFields> = { command_role: v }
                  if (v === 'dc') { patch.shift_filter = 'DS'; patch.post_type = 'permanent' }
                  if (v === 'adc') { patch.shift_filter = 'NS'; patch.post_type = 'permanent' }
                  commit(patch)
                }}
                className={cn(TAP_SELECT_MD, 'mt-1 w-full rounded border border-zinc-300 px-1 text-sm')}
              >
                <option value="">(none)</option>
                <option value="dc">DC</option>
                <option value="adc">ADC</option>
              </select>
            </label>
          </div>

          <div className="text-xs text-zinc-500">
            Area
            <div className="mt-1">
              <AreaField areaId={f.area_id} areaName={f.area_name} areas={areas} disabled={locked} onCommit={commitArea} />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2">
            <div className="text-xs text-zinc-500">
              Day-shift in/out
              <div className="mt-1">
                <TimeRangeField
                  label="Day-shift in/out" start={f.ds_start} end={f.ds_end} disabled={locked}
                  placeholderStart={dutyWindows.duty_ds_start?.slice(0, 5)} placeholderEnd={dutyWindows.duty_ds_end?.slice(0, 5)}
                  onCommit={(s, e) => commit({ ds_start: s, ds_end: e })}
                />
              </div>
            </div>
            <div className="text-xs text-zinc-500">
              Night-shift in/out
              <div className="mt-1">
                <TimeRangeField
                  label="Night-shift in/out" start={f.ns_start} end={f.ns_end} disabled={locked}
                  placeholderStart={dutyWindows.duty_ns_start?.slice(0, 5)} placeholderEnd={dutyWindows.duty_ns_end?.slice(0, 5)}
                  onCommit={(s, e) => commit({ ns_start: s, ns_end: e })}
                />
              </div>
            </div>
          </div>

          {!readOnly && (
            <div className="flex items-center justify-end gap-2 border-t border-zinc-100 pt-2">
              {row.kind === 'update' && (
                <button type="button" onClick={onRemove} className={cn(TAP_MD, 'rounded px-2 py-1 text-xs font-medium text-zinc-600 hover:bg-zinc-100')}>
                  Revert changes
                </button>
              )}
              {row.kind === 'create' && (
                <button type="button" onClick={onRemove} className={cn(TAP_MD, 'rounded px-2 py-1 text-xs font-medium text-zinc-600 hover:bg-zinc-100')}>
                  Remove row
                </button>
              )}
              {row.kind === 'deactivate' && (
                <button type="button" onClick={onRemove} className={cn(TAP_MD, 'rounded px-2 py-1 text-xs font-medium text-zinc-600 hover:bg-zinc-100')}>
                  Undo deactivation
                </button>
              )}
              {(row.kind === 'live' || row.kind === 'update') && (
                <DeactivateAction postLabel={f.post_name || f.post_code || 'this post'} onConfirm={onDeactivate} />
              )}
            </div>
          )}
        </div>
      )}
    </li>
  )
}

export const ProposalCard = memo(ProposalCardImpl)
