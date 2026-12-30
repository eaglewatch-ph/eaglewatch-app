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
import { ArrowDown, ArrowUp } from 'lucide-react'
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
import { PostHoursField } from './PostHoursField'
import { SelectBox } from './PostSelectBox'

// ---------------------------------------------------------------------
// Shared bits — reused by ProposalCard.tsx
// ---------------------------------------------------------------------

export function KindChip({ kind }: { kind: EditorRow['kind'] }) {
  if (kind === 'create') return <span className="rounded-full bg-sky-100 px-1.5 py-0.5 text-[10px] font-semibold text-sky-800 whitespace-nowrap">New</span>
  if (kind === 'update') return <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 whitespace-nowrap">Changed</span>
  if (kind === 'deactivate') return <span className="rounded-full bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-800 whitespace-nowrap">Deactivating</span>
  if (kind === 'reactivate') return <span className="rounded-full bg-success-bg px-1.5 py-0.5 text-xs font-semibold text-success-fg whitespace-nowrap">Coming back</span>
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

/** Why the command role is off on a post coming back. */
export const BACK_ROLE_HINT = 'Set it after the post is back.'

export const ROW_ACTION = 'rounded px-2 py-1 text-xs font-medium disabled:opacity-40'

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

export type MoveProps = {
  /** Set only for an existing post, for someone who may reorder. Stable, so the row memo holds. */
  onMove?: (postId: string, direction: 'up' | 'down') => void
  moveDisabled?: boolean
  isFirst?: boolean
  isLast?: boolean
}

/** Up / down for an existing post. A move is saved at once, not as part of the request. */
export function MoveButtons({ row, onMove, moveDisabled, isFirst, isLast }: MoveProps & { row: EditorRow }) {
  const post = row.livePost
  if (!onMove || !post) return null
  // Not named `className`: the tap-target check would read every `className=` in this file as this constant.
  const moveClass = cn(TAP_ICON_MD, ROW_ACTION, 'inline-flex items-center justify-center text-muted-foreground hover:bg-muted')
  return (
    <>
      <button type="button" aria-label={`Move ${post.post_code} up`} disabled={moveDisabled || isFirst} onClick={() => onMove(post.id, 'up')} className={moveClass}>
        <ArrowUp aria-hidden className="size-4" />
      </button>
      <button type="button" aria-label={`Move ${post.post_code} down`} disabled={moveDisabled || isLast} onClick={() => onMove(post.id, 'down')} className={moveClass}>
        <ArrowDown aria-hidden className="size-4" />
      </button>
    </>
  )
}

// ---------------------------------------------------------------------
// The row itself
// ---------------------------------------------------------------------

export type ProposalRowProps = MoveProps & {
  row: EditorRow
  areas: DetachmentArea[]
  dutyWindows: DetachmentDutyWindows
  readOnly: boolean
  /** A write is running: controls stay where they are, switched off. */
  busy: boolean
  dispatch: Dispatch<EditorAction>
  /** Stable, so the row memo holds. */
  onDuplicate: (clientKey: string) => void
  /** Undefined = this view has no bulk selection. */
  selected?: boolean
  onToggle: (clientKey: string) => void
}

function ProposalRowImpl({ row, areas, dutyWindows, readOnly, busy, dispatch, onDuplicate, selected, onToggle, ...move }: ProposalRowProps) {
  const f = row.fields
  const locked = readOnly || busy || row.kind === 'deactivate'
  const cmdRoleLocked = f.command_role !== null
  // A post coming back keeps its own code and returns without a command role.
  const comingBack = row.kind === 'reactivate'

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
      {selected !== undefined && (
        <td className="px-1 py-2">
          <SelectBox label={`Select ${f.post_code || 'new row'}`} checked={selected} disabled={busy} onChange={() => onToggle(row.clientKey)} />
        </td>
      )}
      <td className="px-2 py-2">
        <div className="flex items-center gap-1.5">
          <CommittedTextField
            value={f.post_code} disabled={locked || comingBack} placeholder="Code"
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
          value={f.command_role ?? ''} disabled={locked || comingBack}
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
        {comingBack && !readOnly && <p className="mt-1 max-w-32 text-xs text-muted-foreground">{BACK_ROLE_HINT}</p>}
      </td>
      <td className="px-2 py-2">
        <AreaField areaId={f.area_id} areaName={f.area_name} areas={areas} disabled={locked} onCommit={commitArea} />
      </td>
      <td className="px-2 py-2">
        <PostHoursField fields={f} dutyWindows={dutyWindows} readOnly={readOnly || row.kind === 'deactivate'} disabled={busy} onCommit={commit} />
      </td>
      <td className="px-2 py-2 text-right whitespace-nowrap">
        {/* A request waiting for approval: nothing to edit, and the move buttons stay, switched off, beside the reason above the table. */}
        {readOnly && <div className="flex items-center justify-end gap-1"><MoveButtons row={row} {...move} /></div>}
        {!readOnly && row.kind !== 'deactivate' && (
          <div className="flex items-center justify-end gap-1">
            <MoveButtons row={row} {...move} />
            <button type="button" disabled={busy} onClick={() => onDuplicate(row.clientKey)} className={cn(TAP_MD, ROW_ACTION, 'text-muted-foreground hover:bg-muted')}>
              Duplicate
            </button>
            {row.kind === 'update' && (
              <button type="button" disabled={busy} onClick={onRemove} className={cn(TAP_MD, ROW_ACTION, 'text-zinc-600 hover:bg-zinc-100')}>
                Revert
              </button>
            )}
            {comingBack ? (
              <button type="button" disabled={busy} onClick={onRemove} className={cn(TAP_MD, ROW_ACTION, 'text-muted-foreground hover:bg-muted')}>
                Undo
              </button>
            ) : row.kind === 'create' ? (
              <button
                type="button" disabled={busy} onClick={onRemove} aria-label="Remove row"
                className={cn(TAP_ICON_MD, ROW_ACTION, 'inline-flex items-center justify-center text-zinc-600 hover:bg-zinc-100')}
              >
                Remove
              </button>
            ) : (
              <DeactivateAction postLabel={f.post_name || f.post_code || 'this post'} onConfirm={onDeactivate} disabled={busy} />
            )}
          </div>
        )}
        {!readOnly && row.kind === 'deactivate' && (
          <div className="flex items-center justify-end gap-1">
            <MoveButtons row={row} {...move} />
            <button type="button" disabled={busy} onClick={onRemove} className={cn(TAP_MD, ROW_ACTION, 'text-zinc-600 hover:bg-zinc-100')}>
              Undo
            </button>
          </div>
        )}
      </td>
    </tr>
  )
}

export const ProposalRow = memo(ProposalRowImpl)
