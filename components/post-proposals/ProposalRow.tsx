// components/post-proposals/ProposalRow.tsx — one desktop <tr> in the
// proposal grid. Receives a pre-built `EditorRow` (computed once per state
// change in ProposalEditor, not per row) and the reducer's `dispatch`
// directly (a stable reference from useReducer) so this component never
// needs its own per-row closures from the parent. Wrapped in React.memo:
// ProposalEditor reuses the same `row` object reference across renders for
// every row whose underlying live post / proposal item didn't change, so an
// edit to one row among Eton's 134 re-renders exactly one <tr>.
'use client'

import { memo, useEffect, useState, type Dispatch } from 'react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Textarea } from '@/components/ui/textarea'
import { DaysActivePopover } from '@/components/ui/DaysActivePopover'
import { TAP_ICON_MD, TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { DetachmentArea, DetachmentDutyWindows } from '@/lib/detachment-areas/types'
import type { CommandRole, PostType, ShiftFilter } from '@/lib/post-proposals/types'
import type { EditableProposalFields } from '@/lib/post-proposals/fields'
import type { EditorAction } from './editor-state'
import { editorActions } from './editor-state'
import type { EditorRow } from './ProposalEditor'

// ---------------------------------------------------------------------
// Shared bits — reused by ProposalCard.tsx
// ---------------------------------------------------------------------

export function KindChip({ kind }: { kind: EditorRow['kind'] }) {
  if (kind === 'create') return <span className="rounded-full bg-sky-100 px-1.5 py-0.5 text-[10px] font-semibold text-sky-800 whitespace-nowrap">New</span>
  if (kind === 'update') return <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 whitespace-nowrap">Changed</span>
  if (kind === 'deactivate') return <span className="rounded-full bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-800 whitespace-nowrap">Deactivating</span>
  return null
}

/** Text input that only dispatches on blur — keystrokes stay purely local so
 *  typing in one row's post_code never re-renders the other 133. */
export function CommittedTextField({
  value, onCommit, disabled, placeholder, className,
}: { value: string; onCommit: (next: string) => void; disabled?: boolean; placeholder?: string; className?: string }) {
  const [local, setLocal] = useState(value)
  useEffect(() => { setLocal(value) }, [value])
  return (
    <input
      value={local}
      disabled={disabled}
      placeholder={placeholder}
      onChange={e => setLocal(e.target.value)}
      onBlur={() => { if (local !== value) onCommit(local) }}
      className={cn(TAP_MD, 'w-full rounded border border-zinc-300 px-1.5 py-1 text-base md:text-sm disabled:bg-zinc-50 disabled:text-zinc-400', className)}
    />
  )
}

const NEW_AREA_SENTINEL = '__new__'
const NO_AREA_SENTINEL = '__none__'

/** A live area picker plus a free-text "New area…" fallback — a chosen area
 *  commits {areaId, areaName}; a typed new name commits {null, name}. */
export function AreaField({
  areaId, areaName, areas, disabled, onCommit,
}: {
  areaId: string | null; areaName: string | null; areas: DetachmentArea[]; disabled?: boolean
  onCommit: (areaId: string | null, areaName: string | null) => void
}) {
  const startsAsNew = areaId === null && !!areaName
  const [selectValue, setSelectValue] = useState(areaId ?? (startsAsNew ? NEW_AREA_SENTINEL : NO_AREA_SENTINEL))
  const [newName, setNewName] = useState(startsAsNew ? (areaName as string) : '')

  useEffect(() => {
    const isNew = areaId === null && !!areaName
    setSelectValue(areaId ?? (isNew ? NEW_AREA_SENTINEL : NO_AREA_SENTINEL))
    setNewName(isNew ? (areaName as string) : '')
  }, [areaId, areaName])

  return (
    <div className="flex min-w-[9rem] flex-col gap-1">
      <select
        value={selectValue}
        disabled={disabled}
        onChange={e => {
          const v = e.target.value
          setSelectValue(v)
          if (v === NO_AREA_SENTINEL) { setNewName(''); onCommit(null, null) }
          else if (v === NEW_AREA_SENTINEL) { /* wait for a name before committing */ }
          else { const a = areas.find(x => x.id === v); onCommit(v, a?.name ?? null) }
        }}
        className={cn(TAP_SELECT_MD, 'w-full rounded border border-zinc-300 px-1 text-xs md:text-sm')}
      >
        <option value={NO_AREA_SENTINEL}>(no area)</option>
        {areas.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
        <option value={NEW_AREA_SENTINEL}>+ New area…</option>
      </select>
      {selectValue === NEW_AREA_SENTINEL && (
        <input
          value={newName}
          disabled={disabled}
          placeholder="New area name"
          onChange={e => setNewName(e.target.value)}
          onBlur={() => onCommit(null, newName.trim() || null)}
          className={cn(TAP_MD, 'w-full rounded border border-zinc-300 px-1.5 py-1 text-xs md:text-sm')}
        />
      )}
    </div>
  )
}

function toInputTime(v: string | null): string { return v ? v.slice(0, 5) : '' }
function fromInputTime(v: string): string | null { return v ? `${v}:00` : null }

/** One shift's in/out pair (e.g. DS start + DS end). Native `<input
 *  type="time">` values are "HH:MM"; the stored column is "HH:MM:SS". */
export function TimeRangeField({
  label, start, end, onCommit, disabled, placeholderStart, placeholderEnd,
}: {
  label: string; start: string | null; end: string | null
  onCommit: (start: string | null, end: string | null) => void
  disabled?: boolean; placeholderStart?: string; placeholderEnd?: string
}) {
  const [localStart, setLocalStart] = useState(toInputTime(start))
  const [localEnd, setLocalEnd] = useState(toInputTime(end))
  useEffect(() => { setLocalStart(toInputTime(start)); setLocalEnd(toInputTime(end)) }, [start, end])

  const commit = (s: string, e: string) => {
    if (s === toInputTime(start) && e === toInputTime(end)) return
    onCommit(fromInputTime(s), fromInputTime(e))
  }

  return (
    <div className="flex items-center gap-1">
      <span className="sr-only">{label}</span>
      <input
        type="time" value={localStart} disabled={disabled} placeholder={placeholderStart}
        onChange={e => setLocalStart(e.target.value)}
        onBlur={() => commit(localStart, localEnd)}
        className={cn(TAP_MD, 'w-[6.5rem] rounded border border-zinc-300 px-1 text-xs md:text-sm')}
      />
      <span aria-hidden className="text-zinc-400">–</span>
      <input
        type="time" value={localEnd} disabled={disabled} placeholder={placeholderEnd}
        onChange={e => setLocalEnd(e.target.value)}
        onBlur={() => commit(localStart, localEnd)}
        className={cn(TAP_MD, 'w-[6.5rem] rounded border border-zinc-300 px-1 text-xs md:text-sm')}
      />
    </div>
  )
}

/** The only path that can produce op:'deactivate' — requires a non-blank
 *  note, matching handleMarkDeactivate's own guard in editor-state.ts. */
export function DeactivateAction({
  postLabel, onConfirm, disabled,
}: { postLabel: string; onConfirm: (note: string) => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false)
  const [note, setNote] = useState('')
  return (
    <Popover open={open} onOpenChange={o => { setOpen(o); if (!o) setNote('') }}>
      <PopoverTrigger asChild>
        <button
          type="button" disabled={disabled}
          className={cn(TAP_MD, 'rounded px-2 py-1 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-40 disabled:cursor-not-allowed')}
        >
          Deactivate
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 space-y-2">
        <p className="text-xs text-zinc-600">Why is &quot;{postLabel}&quot; being deactivated? A reason is required.</p>
        <Textarea value={note} onChange={e => setNote(e.target.value)} rows={2} placeholder="Reason…" className={TAP_MD} />
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="outline" className={TAP_MD} onClick={() => setOpen(false)}>Cancel</Button>
          <Button
            type="button" size="sm" variant="destructive" className={TAP_MD}
            disabled={note.trim() === ''}
            onClick={() => { onConfirm(note.trim()); setOpen(false); setNote('') }}
          >
            Confirm
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

// ---------------------------------------------------------------------
// The row itself
// ---------------------------------------------------------------------

export type ProposalRowProps = {
  row: EditorRow
  areas: DetachmentArea[]
  dutyWindows: DetachmentDutyWindows
  readOnly: boolean
  dispatch: Dispatch<EditorAction>
}

function ProposalRowImpl({ row, areas, dutyWindows, readOnly, dispatch }: ProposalRowProps) {
  const f = row.fields
  const locked = readOnly || row.kind === 'deactivate'
  const cmdRoleLocked = f.command_role !== null

  const commit = (patch: Partial<EditableProposalFields>) => dispatch(editorActions.editRow(row.clientKey, patch))
  const commitArea = (areaId: string | null, areaName: string | null) => dispatch(editorActions.setArea(row.clientKey, areaId, areaName))
  const onDeactivate = (note: string) => dispatch(editorActions.markDeactivate(row.clientKey, note))
  const onRemove = () => dispatch(editorActions.removeRow(row.clientKey))

  return (
    <tr
      id={`prow-${row.clientKey}`}
      className={cn(
        'border-t align-top',
        row.livePost ? 'border-l-2 border-l-zinc-300' : 'border-l-2 border-l-transparent',
        row.kind === 'deactivate' ? 'bg-rose-50/40' : 'hover:bg-zinc-50',
      )}
    >
      <td className="px-2 py-2">
        <div className="flex items-center gap-1.5">
          <CommittedTextField
            value={f.post_code} disabled={locked} placeholder="Code"
            onCommit={v => commit({ post_code: v })}
            className="w-20"
          />
          <KindChip kind={row.kind} />
        </div>
      </td>
      <td className="px-2 py-2">
        <CommittedTextField
          value={f.post_name} disabled={locked} placeholder="Post name"
          onCommit={v => commit({ post_name: v })}
          className={cn('w-48', row.kind === 'deactivate' && 'line-through')}
        />
        {row.kind === 'deactivate' && row.item?.note && (
          <p className="mt-1 text-[11px] text-rose-700">Reason: {row.item.note}</p>
        )}
      </td>
      <td className="px-2 py-2">
        <select
          value={f.shift_filter} disabled={locked || cmdRoleLocked}
          onChange={e => commit({ shift_filter: e.target.value as ShiftFilter })}
          className={cn(TAP_SELECT_MD, 'rounded border border-zinc-300 px-1 text-xs md:text-sm')}
        >
          <option value="DS">DS</option><option value="NS">NS</option><option value="BOTH">BOTH</option>
        </select>
      </td>
      <td className="px-2 py-2">
        <select
          value={f.post_type} disabled={locked || cmdRoleLocked}
          onChange={e => commit({ post_type: e.target.value as PostType })}
          className={cn(TAP_SELECT_MD, 'rounded border border-zinc-300 px-1 text-xs md:text-sm')}
        >
          <option value="permanent">Permanent</option><option value="temporary">Temporary</option>
        </select>
      </td>
      <td className="px-2 py-2">
        <DaysActivePopover value={f.days_active} disabled={locked} onChange={next => commit({ days_active: next as EditableProposalFields['days_active'] })} />
      </td>
      <td className="px-2 py-2">
        <select
          value={f.command_role ?? ''} disabled={locked}
          onChange={e => {
            const v = (e.target.value || null) as CommandRole
            const patch: Partial<EditableProposalFields> = { command_role: v }
            if (v === 'dc') { patch.shift_filter = 'DS'; patch.post_type = 'permanent' }
            if (v === 'adc') { patch.shift_filter = 'NS'; patch.post_type = 'permanent' }
            commit(patch)
          }}
          className={cn(TAP_SELECT_MD, 'rounded border border-zinc-300 px-1 text-xs md:text-sm')}
        >
          <option value="">(none)</option>
          <option value="dc">DC</option>
          <option value="adc">ADC</option>
        </select>
      </td>
      <td className="px-2 py-2">
        <AreaField areaId={f.area_id} areaName={f.area_name} areas={areas} disabled={locked} onCommit={commitArea} />
      </td>
      <td className="px-2 py-2">
        <TimeRangeField
          label="Day-shift in/out" start={f.ds_start} end={f.ds_end} disabled={locked}
          placeholderStart={dutyWindows.duty_ds_start?.slice(0, 5)} placeholderEnd={dutyWindows.duty_ds_end?.slice(0, 5)}
          onCommit={(s, e) => commit({ ds_start: s, ds_end: e })}
        />
      </td>
      <td className="px-2 py-2">
        <TimeRangeField
          label="Night-shift in/out" start={f.ns_start} end={f.ns_end} disabled={locked}
          placeholderStart={dutyWindows.duty_ns_start?.slice(0, 5)} placeholderEnd={dutyWindows.duty_ns_end?.slice(0, 5)}
          onCommit={(s, e) => commit({ ns_start: s, ns_end: e })}
        />
      </td>
      <td className="px-2 py-2 text-right whitespace-nowrap">
        {!readOnly && row.kind !== 'deactivate' && (
          <div className="flex items-center justify-end gap-1">
            {row.kind === 'update' && (
              <button type="button" onClick={onRemove} className={cn(TAP_MD, 'rounded px-2 py-1 text-xs font-medium text-zinc-600 hover:bg-zinc-100')}>
                Revert
              </button>
            )}
            {row.kind === 'create' ? (
              <button
                type="button" onClick={onRemove} aria-label="Remove row"
                className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center rounded px-2 py-1 text-xs font-medium text-zinc-600 hover:bg-zinc-100')}
              >
                Remove
              </button>
            ) : (
              <DeactivateAction postLabel={f.post_name || f.post_code || 'this post'} onConfirm={onDeactivate} />
            )}
          </div>
        )}
        {!readOnly && row.kind === 'deactivate' && (
          <button type="button" onClick={onRemove} className={cn(TAP_MD, 'rounded px-2 py-1 text-xs font-medium text-zinc-600 hover:bg-zinc-100')}>
            Undo
          </button>
        )}
      </td>
    </tr>
  )
}

export const ProposalRow = memo(ProposalRowImpl)
