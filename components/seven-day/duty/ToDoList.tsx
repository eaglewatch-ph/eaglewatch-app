'use client'

// The open cases in three blocks: the ones whose last reason still fits, the ones that need a reason, and the returned ones. It keeps no state
// of its own (it leaves the screen on the Filed tab): ticks and the send belong to the page.
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { reasonWords } from '@/lib/seven-day/presets'
import { SEVEN_DAY_MAX_BULK_CASES } from '@/lib/seven-day/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { countWords, returnNotes, type ToDoCase, type ToDoLists } from './model'
import { ToDoRow, type ToDoRowActions } from './ToDoRow'
import type { FileVia } from './use-file-reasons'

const count = (n: number) => <span className="text-sm font-normal text-muted-foreground">{n}</span>

/** The block's button stays in reach at the bottom of a long list. */
function BlockButton({ ticked, label, sending, busy, onClick }: { ticked: readonly ToDoCase[]; label: string; sending: boolean; busy: boolean; onClick: () => void }) {
  const tooMany = ticked.length > SEVEN_DAY_MAX_BULK_CASES
  return (
    <div className="sticky bottom-0 -mx-4 -mb-4 rounded-b-lg border-t bg-card px-4 py-3">
      <Button type="button" className={`${TAP_MD} w-full sm:w-auto`} disabled={busy || tooMany || ticked.length === 0} onClick={onClick}>
        {sending ? 'Sending…' : tooMany ? `Up to ${SEVEN_DAY_MAX_BULK_CASES} at a time` : ticked.length ? `${label} ${countWords(ticked)}` : 'Tick a guard first'}
      </Button>
    </div>
  )
}

export function ToDoList({ lists, canFile, running, isOn, onTick, onConfirm, onGiveMany, actions }: {
  lists: ToDoLists
  canFile: boolean
  /** The send under way, by where it started. */
  running: FileVia | null
  isOn: (c: ToDoCase) => boolean
  onTick: (cases: readonly ToDoCase[], on: boolean) => void
  /** File each case's own last reason, at once. */
  onConfirm: (cases: ToDoCase[]) => void
  onGiveMany: (cases: ToDoCase[]) => void
  actions: ToDoRowActions
}) {
  const busy = running !== null
  const need = [...lists.fresh, ...lists.older]
  const tickable = need.filter((c) => !c.tooMany).slice(0, SEVEN_DAY_MAX_BULK_CASES)
  const allTicked = tickable.length > 0 && tickable.every(isOn)
  const tickOf = (c: ToDoCase) => ({ on: isOn(c), onChange: (on: boolean) => onTick([c], on) })
  const rows = (cases: readonly ToDoCase[], render: (c: ToDoCase) => ReactNode) => <ul>{cases.map(render)}</ul>
  const needRow = (c: ToDoCase) => <ToDoRow key={c.key} item={c} canFile={canFile} busy={busy} tick={tickOf(c)} menuGive actions={actions} />

  return (
    <>
      {lists.confirm.length > 0 && (
        <Panel title={<>Confirm today {count(lists.confirm.length)}</>}>
          <p className="text-sm text-muted-foreground">Still on duty. Is the reason the same?</p>
          {rows(lists.confirm, (c) => (
            <ToDoRow key={c.key} item={c} canFile={canFile} busy={busy} tick={tickOf(c)} button="Change" overdueChip actions={actions}>
              {c.last && <p>{reasonWords(c.last.reason_preset, c.last.reason_text)}</p>}
            </ToDoRow>
          ))}
          {canFile && <BlockButton ticked={lists.confirm.filter(isOn)} label="Same reason for" sending={running === 'confirm'} busy={busy} onClick={() => onConfirm(lists.confirm.filter(isOn))} />}
        </Panel>
      )}

      {need.length > 0 && (
        <Panel
          title={<>Needs a reason {count(need.length)}</>}
          actions={canFile && tickable.length > 0 ? (
            <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={() => onTick(allTicked ? need : tickable, !allTicked)}>{allTicked ? 'Untick all' : 'Tick all'}</Button>
          ) : undefined}
        >
          {rows(lists.fresh, needRow)}
          {lists.older.length > 0 && (
            <>
              <h3 className="mt-2 text-sm font-semibold">Older, waiting more than 2 days</h3>
              {rows(lists.older, needRow)}
            </>
          )}
          {canFile && <BlockButton ticked={need.filter(isOn)} label="Give a reason for" sending={false} busy={busy} onClick={() => onGiveMany(need.filter(isOn))} />}
        </Panel>
      )}

      {lists.returned.length > 0 && (
        <Panel title={<>Returned to you {count(lists.returned.length)}</>}>
          {rows(lists.returned, (c) => {
            const notes = returnNotes(c.days)
            return (
              <ToDoRow key={c.key} item={c} canFile={canFile} busy={busy} tick={null} button="Fix the reason" overdueChip actions={actions}>
                {notes.map((n) => <p key={n.id}>Manager&apos;s note{notes.length > 1 ? ` (${n.numbers.length === 1 ? 'day' : 'days'} ${n.numbers.join(', ')})` : ''}: {n.note}</p>)}
              </ToDoRow>
            )
          })}
        </Panel>
      )}
    </>
  )
}
