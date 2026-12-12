'use client'

// "What needs attention" on the McDo UIR Stats Overview: ONE card, a switcher between the five lists (failed -> retry, uncertain ->
// resolve, duplicates -> clear, AI tidy-up failed -> send as written, repeats -> read-only) and ONE server-paged table for the
// selected list (`?list=`, `?page=` and `?size=` in the URL, 25 rows by default). Every list with an action has a tick box per row and
// a bulk bar (the same action for all ticked rows of the page; the Repeats list stays read-only). The row actions live with the UIR screens (uir/mcdo/actions.ts); each
// revalidates the admin tabs, so a success needs no refresh here (h21).
import { useMemo, useState } from 'react'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import McdoUrlPager from '@/components/reports/McdoUrlPager'
import { MCDO_ADMIN_PATHS, pagerHref } from '@/lib/mcdo-form/routes'
import { cn } from '@/lib/utils'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { bulkAttentionAction, clearDuplicate, resolveUncertain, retrySend, sendWithoutTidy, type BulkAttentionKind } from '@/app/dashboard/reports/securityassistant/uir/mcdo/actions'
import { useRunner } from './useRunner'
import { DEFAULT_LIST_PAGE_SIZE, LIST_KEYS, LIST_META, LIST_PAGE_SIZES, type ListKey, type ListRow, type OverviewData } from './types'

const UIR = '/dashboard/reports/securityassistant/uir'

type Run = ReturnType<typeof useRunner>['run']

/** A confirm dialog, with one required text field (why) unless `requireReason` is off. Used by "clear duplicate", "send without
 *  tidy-up" and the bulk bar. `onSubmit` answers true when it worked (the dialog then closes). */
function ReasonDialog({ open, onOpenChange, title, body, confirmLabel, requireReason = true, onSubmit }: {
  open: boolean; onOpenChange: (open: boolean) => void; title: string; body: string; confirmLabel: string; requireReason?: boolean; onSubmit: (reason: string) => Promise<boolean>
}) {
  const [reason, setReason] = useState('')
  const [missing, setMissing] = useState(false)
  const [pending, setPending] = useState(false)
  // The draft is per opening (the dialog stays mounted across selections): whenever it closes - cancel, Escape, a success, or the parent
  // closing it because the selection emptied - the text goes; a failed submit keeps the dialog open, so it keeps the draft for the retry.
  const [wasOpen, setWasOpen] = useState(open)
  if (wasOpen !== open) { setWasOpen(open); if (!open) { setReason(''); setMissing(false) } }
  return (
    <ConfirmActionDialog
      open={open} onOpenChange={onOpenChange} title={title} confirmLabel={confirmLabel} pending={pending}
      description={(
        <span className="block">
          <span className="block">{body}</span>
          {requireReason ? (
            <label className="mt-2 block text-sm">Why (a few words)
              <input className="mt-1 block w-full rounded-md border border-gray-300 px-2 py-1" value={reason} maxLength={300} onChange={(e) => { setReason(e.target.value); setMissing(false) }} />
            </label>
          ) : null}
          {missing ? <span role="alert" className="mt-1 block text-sm text-red-700">Say why first.</span> : null}
        </span>
      )}
      onConfirm={async () => {
        if (requireReason && reason.trim() === '') { setMissing(true); return }
        setPending(true)
        const ok = await onSubmit(reason.trim())
        setPending(false)
        if (ok) { onOpenChange(false); setReason('') }
      }}
    />
  )
}

/** A button that opens a ReasonDialog (the per-row "Clear" and "Send without tidy-up"). */
function ReasonButton({ label, title, body, confirmLabel, disabled, onSubmit }: {
  label: string; title: string; body: string; confirmLabel: string; disabled: boolean; onSubmit: (reason: string) => Promise<boolean>
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => setOpen(true)}>{label}</Button>
      <ReasonDialog open={open} onOpenChange={setOpen} title={title} body={body} confirmLabel={confirmLabel} onSubmit={onSubmit} />
    </>
  )
}

function ResolveButton({ disabled, onSubmit }: { disabled: boolean; onSubmit: (o: { kind: 'sent'; responseId: string } | { kind: 'not_sent' }) => Promise<boolean> }) {
  const [open, setOpen] = useState(false)
  const [kind, setKind] = useState<'sent' | 'not_sent'>('sent')
  const [responseId, setResponseId] = useState('')
  const [pending, setPending] = useState(false)
  return (
    <>
      <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => setOpen(true)}>Resolve</Button>
      <ConfirmActionDialog
        open={open} onOpenChange={setOpen} title="Resolve this report" confirmLabel="Save" pending={pending}
        description={(
          <span className="block text-sm">
            <span className="block">Check McDo&apos;s form results, then say what you found.</span>
            <label className="mt-2 flex items-center gap-2"><input type="radio" checked={kind === 'sent'} onChange={() => setKind('sent')} /> It is in McDo&apos;s form</label>
            {kind === 'sent' ? (
              <label className="mt-1 block pl-6">Response number (digits only)
                <input className="mt-1 block w-40 rounded-md border border-gray-300 px-2 py-1" inputMode="numeric" value={responseId} onChange={(e) => setResponseId(e.target.value)} />
              </label>
            ) : null}
            <label className="mt-1 flex items-center gap-2"><input type="radio" checked={kind === 'not_sent'} onChange={() => setKind('not_sent')} /> It is NOT in the form (send it again)</label>
          </span>
        )}
        onConfirm={async () => {
          setPending(true)
          const ok = await onSubmit(kind === 'sent' ? { kind: 'sent', responseId: responseId.trim() } : { kind: 'not_sent' })
          setPending(false)
          if (ok) { setOpen(false); setResponseId('') }
        }}
      />
    </>
  )
}

/** The bulk bar of each list that has one: the button text, what the confirm says, and whether it needs the shared "why". */
const BULK: Record<BulkAttentionKind, { button: string; body: string; confirm: string; reason: boolean }> = {
  failed: { button: 'Retry', body: 'They go back in the queue.', confirm: 'Retry', reason: false },
  uncertain: { button: "Not in McDo's form — send again", body: "You checked McDo's form results and these reports are NOT in it. They are queued to be sent again.", confirm: 'Send again', reason: false },
  duplicates: { button: 'Clear duplicate', body: 'These reports go back through the checks and will be sent.', confirm: 'Clear duplicate', reason: true },
  'ai-failed': { button: 'Send as written', body: 'These reports are queued exactly as written, without the AI tidy-up.', confirm: 'Send as written', reason: true },
}

const plural = (n: number) => `${n} report${n === 1 ? '' : 's'}`

/** "Done for 3; 1 had already changed; 1 failed." */
function bulkToast(r: { done: number; stale: number; failed: number }): string {
  return `Done for ${r.done}${r.stale > 0 ? `; ${r.stale} had already changed` : ''}${r.failed > 0 ? `; ${r.failed} failed` : ''}.`
}

const TAB = 'inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border px-3 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-blue-500'

export default function SendLists({ data }: { data: OverviewData }) {
  const { busy, run } = useRunner('That change', 'saved', 'mcdo-uir-stats:lists')
  const { attention: a, canEdit } = data
  const bulkBusy = busy === 'bulk'
  const off = !canEdit || bulkBusy
  const act = (run as Run)
  const meta = LIST_META[a.selected]
  const showCode = a.selected === 'failed'
  const isUncertain = a.selected === 'uncertain'
  const hasAction = a.selected !== 'repeats'
  const bulk = a.selected === 'repeats' ? null : BULK[a.selected]
  const sizeParam = a.pageSize === DEFAULT_LIST_PAGE_SIZE ? null : String(a.pageSize)

  // The ticked rows belong to ONE (list, page, size): any change of those starts an empty selection, and a repaint that drops a
  // ticked row drops it from the count and the action too (picked ∩ rows on screen). A tick remembers the attempt the admin was looking
  // at: when a repaint puts a newer attempt under the same report, that tick no longer counts (the admin never checked the new one).
  const scope = `${a.selected}|${a.page}|${a.pageSize}`
  const [sel, setSel] = useState<{ scope: string; picks: Record<string, string | null> }>({ scope, picks: {} })
  const [bulkOpen, setBulkOpen] = useState(false)
  // a new list, page or size forgets the old ticks for good (not just hides them: paging back must not bring them back)
  if (sel.scope !== scope) setSel({ scope, picks: {} })
  const pageIds = useMemo(() => a.rows.map((r) => r.uirId), [a.rows])
  const selectedRows = useMemo(() => (sel.scope === scope ? a.rows.filter((r) => r.uirId in sel.picks && sel.picks[r.uirId] === r.attemptId) : []), [sel, scope, a.rows])
  const selected = useMemo(() => selectedRows.map((r) => r.uirId), [selectedRows])
  const allOnPage = pageIds.length > 0 && selected.length === pageIds.length
  const picksOf = (rows: ListRow[]) => Object.fromEntries(rows.map((r) => [r.uirId, r.attemptId]))
  const toggleRow = (r: ListRow) => setSel({ scope, picks: selected.includes(r.uirId) ? picksOf(selectedRows.filter((x) => x.uirId !== r.uirId)) : picksOf([...selectedRows, r]) })
  const togglePage = (checked: boolean) => setSel({ scope, picks: checked ? picksOf(a.rows) : {} })
  const clearSel = () => setSel({ scope, picks: {} })
  // an emptied selection (an all-stale run repainted the list) closes the confirm instead of leaving "Do this to 0 reports?" open
  if (bulkOpen && selected.length === 0) setBulkOpen(false)

  const runBulk = async (reason: string): Promise<boolean> => {
    if (!bulk || a.selected === 'repeats') return false
    const kind = a.selected
    // Uncertain: the attempt each tick was made on (not whatever is on screen now), so a report that was sent again meanwhile is not queued a second time
    const attemptIds = kind === 'uncertain' ? Object.fromEntries(selectedRows.map((r) => [r.uirId, sel.picks[r.uirId]])) : undefined
    const res = await act('bulk', () => bulkAttentionAction({ kind, uirIds: selected, reason: bulk.reason ? reason : undefined, ...(attemptIds ? { attemptIds } : {}) }), bulkToast)
    if (res !== null) clearSel()
    return res !== null
  }

  const action = (key: ListKey, r: ListRow): React.ReactNode => {
    switch (key) {
      case 'failed':
        return <Button type="button" size="sm" variant="outline" disabled={off || busy === r.uirId} onClick={() => void act(r.uirId, () => retrySend(r.uirId), 'Back in the queue.')}>{busy === r.uirId ? 'Working…' : 'Retry'}</Button>
      case 'uncertain':
        // keyed by the attempt: a repaint that puts a newer attempt under this report closes a dialog opened on the old one (the admin checked A, not B)
        return <ResolveButton key={r.attemptId ?? 'none'} disabled={off || busy === r.uirId} onSubmit={async (o) => (await act(r.uirId, () => resolveUncertain(r.uirId, o.kind === 'not_sent' ? { kind: 'not_sent', attemptId: r.attemptId } : o), 'Resolved.')) !== null} />
      case 'duplicates':
        return <ReasonButton label="Clear" title="Not a duplicate?" body="This report goes back through the checks and will be sent." confirmLabel="Clear duplicate" disabled={off || busy === r.uirId}
          onSubmit={async (reason) => (await act(r.uirId, () => clearDuplicate(r.uirId, reason), 'Duplicate cleared.')) !== null} />
      case 'ai-failed':
        return <ReasonButton label="Send without tidy-up" title="Send without tidy-up?" body="The report is queued exactly as written." confirmLabel="Send as written" disabled={off || busy === r.uirId}
          onSubmit={async (reason) => (await act(r.uirId, () => sendWithoutTidy(r.uirId, reason), 'Queued as written.')) !== null} />
      default:
        return null
    }
  }

  return (
    <Card className="gap-3 py-4" data-testid="mcdo-attention">
      <CardContent className="grid gap-3 px-4">
        <h2 id="mcdo-lists-h" className="text-base font-semibold text-gray-900">What needs attention</h2>
        <nav aria-label="Lists that need attention" className="flex gap-2 overflow-x-auto pb-1">
          {LIST_KEYS.map((k) => (
            <Link
              key={k} href={pagerHref(MCDO_ADMIN_PATHS.overview, { list: k, size: sizeParam }, 1)} aria-current={k === a.selected ? 'true' : undefined}
              className={cn(TAB, k === a.selected ? 'border-gray-900 bg-gray-900 text-white' : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50')}
            >
              {LIST_META[k].label} <span className="tabular-nums">({a.counts[k]})</span>
            </Link>
          ))}
        </nav>
        <p className="text-xs text-gray-500">{meta.hint}</p>
        {a.rows.length === 0 ? <p className="rounded-md border border-dashed border-gray-300 px-3 py-6 text-center text-sm text-gray-500">{meta.empty}</p> : (
          <div className="overflow-hidden rounded-md border border-gray-200">
            {bulk && (
              <div className="flex flex-wrap items-center gap-2 border-b border-gray-200 bg-gray-50 px-3 py-2" data-testid="mcdo-bulk-bar">
                <span className="text-sm font-medium text-gray-700" aria-live="polite">{selected.length > 0 ? `${selected.length} selected` : 'Tick reports to act on several at once'}</span>
                <Button type="button" size="sm" className={TAP_MD} disabled={off || selected.length === 0} onClick={() => setBulkOpen(true)}>{bulk.button}</Button>
                {selected.length > 0 && <Button type="button" size="sm" variant="ghost" className={TAP_MD} disabled={bulkBusy} onClick={clearSel}>Clear selection</Button>}
              </div>
            )}
            <Table aria-labelledby="mcdo-lists-h">
              <TableHeader>
                <TableRow>
                  {hasAction && (
                    <TableHead className="w-10">
                      <label className={cn('flex cursor-pointer items-center justify-center', TAP_ICON_MD)}>
                        {/* tap-ok: native checkbox — the wrapping <label> above is the 44x44 box and forwards the tap */}
                        <input
                          type="checkbox" aria-label="Select all on this page" className="h-4 w-4 rounded border-gray-300" disabled={off}
                          checked={allOnPage} ref={(el) => { if (el) el.indeterminate = !allOnPage && selected.length > 0 }}
                          onChange={(e) => togglePage(e.target.checked)}
                        />
                      </label>
                    </TableHead>
                  )}
                  <TableHead>Report</TableHead>
                  <TableHead>Store</TableHead>
                  <TableHead>Incident date</TableHead>
                  <TableHead>McDo colour</TableHead>
                  <TableHead>Our type</TableHead>
                  {showCode && <TableHead>Error code</TableHead>}
                  {isUncertain && <TableHead>Sent at</TableHead>}
                  {isUncertain && <TableHead>McDo&apos;s reply</TableHead>}
                  {hasAction && <TableHead className="text-right">Action</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {a.rows.map((r) => (
                  <TableRow key={r.uirId}>
                    {hasAction && (
                      <TableCell className="w-10">
                        <label className={cn('flex cursor-pointer items-center justify-center', TAP_ICON_MD)}>
                          {/* tap-ok: native checkbox — the wrapping <label> above is the 44x44 box and forwards the tap */}
                          <input
                            type="checkbox" aria-label={`Select ${r.uirRef ?? r.uirId.slice(0, 8)}`} className="h-4 w-4 rounded border-gray-300" disabled={off}
                            checked={selected.includes(r.uirId)} onChange={() => toggleRow(r)}
                          />
                        </label>
                      </TableCell>
                    )}
                    <TableCell><Link className="font-mono text-xs text-blue-700 hover:underline" href={`${UIR}/${r.uirId}`}>{r.uirRef ?? r.uirId.slice(0, 8)}</Link></TableCell>
                    <TableCell>{r.storeName ?? '—'}</TableCell>
                    <TableCell className="tabular-nums"><PhtDate ymd={r.incidentDay} /></TableCell>
                    <TableCell className="capitalize">{r.colour ?? '—'}</TableCell>
                    <TableCell>{r.ourType ?? 'No type'}</TableCell>
                    {showCode && <TableCell className="font-mono text-xs">{r.code ?? '—'}</TableCell>}
                    {isUncertain && <TableCell className="tabular-nums"><PhtDateTime value={r.sentAt} preset="medium" /></TableCell>}
                    {isUncertain && <TableCell>{r.reply ?? '—'}</TableCell>}
                    {hasAction && <TableCell className="text-right">{action(a.selected, r)}</TableCell>}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <McdoUrlPager page={a.page} perPage={a.pageSize} total={a.total} basePath={MCDO_ADMIN_PATHS.overview} params={{ list: a.selected, size: sizeParam }} alwaysShowNav sizeOptions={[...LIST_PAGE_SIZES]} />
          </div>
        )}
        {bulk && (
          <ReasonDialog
            open={bulkOpen} onOpenChange={setBulkOpen} title={`Do this to ${plural(selected.length)}?`} body={bulk.body} confirmLabel={bulk.confirm}
            requireReason={bulk.reason} onSubmit={runBulk}
          />
        )}
      </CardContent>
    </Card>
  )
}
