'use client'

// The open cases in three blocks: the ones whose last reason still fits, the ones that need a reason, and the returned ones. It keeps no state
// of its own (it leaves the screen on the Filed tab): ticks and the send belong to the page.
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { reasonWords } from '@/lib/seven-day/presets'
import type { PageLayout } from '@/lib/ui/page-layout'
import { SEVEN_DAY_MAX_BULK_CASES } from '@/lib/seven-day/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { NAME_COL, PIN_LEFT, PIN_RIGHT, PinnedTable } from '../case-list/PinnedTable'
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
        {sending ? 'Sending…' : tooMany ? `Up to ${SEVEN_DAY_MAX_BULK_CASES} at a time: untick ${ticked.length - SEVEN_DAY_MAX_BULK_CASES}` : ticked.length ? `${label} ${countWords(ticked)}` : 'Tick a guard first'}
      </Button>
    </div>
  )
}

/** The sticky button must not hide the control the keyboard is on. */
const CLEAR_OF_BUTTON = '[&_a]:scroll-mb-20 [&_button]:scroll-mb-20'

/** Below md the laptop table runs to the block's edges: more of it shows between the pinned cells. */
const EDGE_TO_EDGE = 'mt-2 max-md:-mx-4 max-md:[&>div]:rounded-none max-md:[&>div]:border-x-0'

export function ToDoList({ layout, lists, canFile, running, isOn, confirmCapped, onTick, onConfirm, onGiveMany, actions }: {
  layout: PageLayout
  lists: ToDoLists
  canFile: boolean
  /** The send under way, by where it started. */
  running: FileVia | null
  isOn: (c: ToDoCase) => boolean
  /** "Confirm today" holds more than one send takes, and its ticks are still the first of them. */
  confirmCapped: boolean
  onTick: (cases: readonly ToDoCase[], on: boolean) => void
  /** File each case's own last reason, at once. */
  onConfirm: (cases: ToDoCase[]) => void
  onGiveMany: (cases: ToDoCase[]) => void
  actions: ToDoRowActions
}) {
  const busy = running !== null
  const need = [...lists.fresh, ...lists.older]
  const sendable = need.filter((c) => !c.tooMany)
  const tickable = sendable.slice(0, SEVEN_DAY_MAX_BULK_CASES)
  const overLimit = sendable.length > SEVEN_DAY_MAX_BULK_CASES
  const allTicked = tickable.length > 0 && tickable.every(isOn)
  const needTicked = need.filter(isOn)
  const tickOf = (c: ToDoCase) => ({ on: isOn(c), onChange: (on: boolean) => onTick([c], on) })
  const panel = layout === 'phone' ? 'max-w-2xl' : undefined

  /** `extra` = the heading of the block's own column in the laptop table. */
  const rows = (label: string, cases: readonly ToDoCase[], render: (c: ToDoCase) => ReactNode, { ticks, extra }: { ticks: boolean; extra?: string }) => (
    <div className={cn(CLEAR_OF_BUTTON, layout === 'laptop' && EDGE_TO_EDGE)}>
      {layout === 'phone' ? <ul>{cases.map(render)}</ul> : (
        <PinnedTable
          label={label}
          head={(
            <>
              <th scope="col" className={cn(PIN_LEFT, NAME_COL, 'p-2 font-medium')}>{ticks && canFile && <span className="sr-only">Tick, </span>}Guard</th>
              <th scope="col" className="p-2 font-medium">Days</th>
              <th scope="col" className="p-2 font-medium">Site</th>
              {extra && <th scope="col" className="p-2 font-medium">{extra}</th>}
              <th scope="col" className={cn(PIN_RIGHT, 'w-[7.5rem] p-2 lg:w-64')}><span className="sr-only">Actions</span></th>
            </>
          )}
        >
          {cases.map(render)}
        </PinnedTable>
      )}
    </div>
  )
  const needRow = (c: ToDoCase) => <ToDoRow key={c.key} layout={layout} item={c} canFile={canFile} busy={busy} tick={tickOf(c)} tapToTick menuGive actions={actions} />

  return (
    <>
      {lists.confirm.length > 0 && (
        <Panel className={panel} title={<>Confirm today {count(lists.confirm.length)}</>}>
          <p className="text-sm text-muted-foreground">Still on duty. Is the reason the same?</p>
          {confirmCapped && <p className="text-sm text-muted-foreground">Up to {SEVEN_DAY_MAX_BULK_CASES} at a time: the first {SEVEN_DAY_MAX_BULK_CASES} are ticked.</p>}
          {rows('Confirm today', lists.confirm, (c) => (
            <ToDoRow key={c.key} layout={layout} item={c} canFile={canFile} busy={busy} tick={tickOf(c)} button="Change" overdueChip extra actions={actions}>
              {c.last && <p>{reasonWords(c.last.reason_preset, c.last.reason_text)}</p>}
            </ToDoRow>
          ), { ticks: true, extra: 'Last reason' })}
          {canFile && <BlockButton ticked={lists.confirm.filter(isOn)} label="Same reason for" sending={running === 'confirm'} busy={busy} onClick={() => onConfirm(lists.confirm.filter(isOn))} />}
        </Panel>
      )}

      {need.length > 0 && (
        <Panel
          className={panel}
          title={<>Needs a reason {count(need.length)}</>}
          actions={canFile && tickable.length > 0 ? (
            <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={() => onTick(allTicked ? need : tickable, !allTicked)}>
              {allTicked ? 'Untick all' : overLimit ? `Tick the first ${SEVEN_DAY_MAX_BULK_CASES}` : 'Tick all'}
            </Button>
          ) : undefined}
        >
          {canFile && overLimit && allTicked && needTicked.length <= SEVEN_DAY_MAX_BULK_CASES && (
            <p className="text-sm text-muted-foreground">One send takes up to {SEVEN_DAY_MAX_BULK_CASES} cases. Send the ticked ones, then tick the rest.</p>
          )}
          {lists.fresh.length > 0 && rows('Needs a reason', lists.fresh, needRow, { ticks: true })}
          {lists.older.length > 0 && (
            <>
              <h3 className="mt-2 text-sm font-semibold">Older, waiting more than 2 days</h3>
              {rows('Older, waiting more than 2 days', lists.older, needRow, { ticks: true })}
            </>
          )}
          {canFile && <BlockButton ticked={needTicked} label="Give a reason for" sending={false} busy={busy} onClick={() => onGiveMany(needTicked)} />}
        </Panel>
      )}

      {lists.returned.length > 0 && (
        <Panel className={panel} title={<>Returned to you {count(lists.returned.length)}</>}>
          {rows('Returned to you', lists.returned, (c) => {
            const notes = returnNotes(c.days)
            return (
              <ToDoRow key={c.key} layout={layout} item={c} canFile={canFile} busy={busy} tick={null} button="Fix the reason" overdueChip extra actions={actions}>
                {notes.map((n) => <p key={n.id}>Manager&apos;s note{notes.length > 1 ? ` (${n.numbers.length === 1 ? 'day' : 'days'} ${n.numbers.join(', ')})` : ''}: {n.note}</p>)}
              </ToDoRow>
            )
          }, { ticks: false, extra: "Manager's note" })}
        </Panel>
      )}
    </>
  )
}
