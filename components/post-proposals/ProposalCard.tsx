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
import { AreaField, BACK_ROLE_HINT, CommittedTextField, DeactivateAction, KindChip, MoveButtons, ROW_ACTION, type MoveProps } from './ProposalRow'
import { SelectBox } from './PostSelectBox'
import { PostHoursField } from './PostHoursField'

export type ProposalCardProps = MoveProps & {
  row: EditorRow
  areas: DetachmentArea[]
  dutyWindows: DetachmentDutyWindows
  readOnly: boolean
  busy: boolean
  dispatch: Dispatch<EditorAction>
  onDuplicate: (clientKey: string) => void
  selected?: boolean
  onToggle: (clientKey: string) => void
}

function ProposalCardImpl({ row, areas, dutyWindows, readOnly, busy, dispatch, onDuplicate, selected, onToggle, ...move }: ProposalCardProps) {
  const [expanded, setExpanded] = useState(false)
  const f = row.fields
  const locked = readOnly || busy || row.kind === 'deactivate'
  const cmdRoleLocked = f.command_role !== null
  const comingBack = row.kind === 'reactivate'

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
      <div className="flex items-center">
      {selected !== undefined && (
        <SelectBox label={`Select ${f.post_code || 'new row'}`} checked={selected} disabled={busy} onChange={() => onToggle(row.clientKey)} />
      )}
      <button
        type="button"
        onClick={() => setExpanded(v => !v)}
        className={cn(TAP_MD, 'flex min-w-0 flex-1 items-center justify-between gap-2 px-3 py-3 text-left')}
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
      </div>

      {expanded && (
        <div className="space-y-3 border-t border-zinc-100 px-3 py-3">
          <div className="grid grid-cols-2 gap-2">
            <label className="text-xs text-zinc-500">
              Code
              <CommittedTextField value={f.post_code} disabled={locked || comingBack} onCommit={v => commit({ post_code: v })} className="mt-1" />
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
                value={f.command_role ?? ''} disabled={locked || comingBack}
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
              {comingBack && !readOnly && <span className="mt-1 block text-muted-foreground">{BACK_ROLE_HINT}</span>}
            </label>
          </div>

          <div className="text-xs text-zinc-500">
            Area
            <div className="mt-1">
              <AreaField areaId={f.area_id} areaName={f.area_name} areas={areas} disabled={locked} onCommit={commitArea} />
            </div>
          </div>

          <div className="text-xs text-zinc-500">
            Hours
            <div className="mt-1">
              <PostHoursField fields={f} dutyWindows={dutyWindows} readOnly={readOnly || row.kind === 'deactivate'} disabled={busy} onCommit={commit} />
            </div>
          </div>

          {readOnly && <div className="flex justify-end gap-2"><MoveButtons row={row} {...move} /></div>}
          {!readOnly && (
            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-zinc-100 pt-2">
              <MoveButtons row={row} {...move} />
              {row.kind !== 'deactivate' && (
                <button type="button" disabled={busy} onClick={() => onDuplicate(row.clientKey)} className={cn(TAP_MD, ROW_ACTION, 'text-muted-foreground hover:bg-muted')}>
                  Duplicate
                </button>
              )}
              {row.kind === 'update' && (
                <button type="button" disabled={busy} onClick={onRemove} className={cn(TAP_MD, ROW_ACTION, 'text-zinc-600 hover:bg-zinc-100')}>
                  Revert changes
                </button>
              )}
              {row.kind === 'create' && (
                <button type="button" disabled={busy} onClick={onRemove} className={cn(TAP_MD, ROW_ACTION, 'text-zinc-600 hover:bg-zinc-100')}>
                  Remove row
                </button>
              )}
              {comingBack && (
                <button type="button" disabled={busy} onClick={onRemove} className={cn(TAP_MD, ROW_ACTION, 'text-muted-foreground hover:bg-muted')}>
                  Undo reactivation
                </button>
              )}
              {row.kind === 'deactivate' && (
                <button type="button" disabled={busy} onClick={onRemove} className={cn(TAP_MD, ROW_ACTION, 'text-zinc-600 hover:bg-zinc-100')}>
                  Undo deactivation
                </button>
              )}
              {(row.kind === 'live' || row.kind === 'update') && (
                <DeactivateAction postLabel={f.post_name || f.post_code || 'this post'} onConfirm={onDeactivate} disabled={busy} />
              )}
            </div>
          )}
        </div>
      )}
    </li>
  )
}

export const ProposalCard = memo(ProposalCardImpl)
