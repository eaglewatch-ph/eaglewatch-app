'use client'

// Small controls around promises (T9 places them): undo a promise / collected mark (ConfirmActionDialog, h34), HR's one-click "Confirm
// received" from a collected mark, the Keep / Cancel prompt for a flagged promise (R8-2) and the HR list of paper received for a rejected /
// withdrawn renewal with its one-click "Carry to the new submission" (R9-4). Every handler: one action call, a fixed retry sentence on a
// caught failure + an `action.rejected` breadcrumb + ONE refresh; the actions revalidate on success (h21), so success never refreshes.

import { useState } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Button } from '@/components/ui/button'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { carryToResubmission, resolvePromiseMismatch, undoPromiseRow } from '@/lib/doc201/promise-actions'
import { recordHardCopy } from '@/lib/doc201/copy-actions'
import { confirmReceivedInput, mismatchPromptText } from '@/lib/doc201/promise-lanes'
import type { CancelledPaperRow, CopyStatusRow } from '@/lib/doc201/copy-badges'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { TAP_MD } from '@/lib/ui/tap-target'

type Outcome = { error?: string; stale?: boolean; uncertain?: boolean }

/** Shared runner: pending flag, toast, one refresh on stale / uncertain / thrown, none on success. */
function useRunner(verb: string, done: string, breadcrumb: string) {
  const safeRefresh = useSafeRefresh()
  const [busy, setBusy] = useState(false)
  async function run(call: () => Promise<Outcome & Record<string, unknown>>, success: string): Promise<boolean> {
    setBusy(true)
    try {
      const res = await call()
      // The server answered (ok or a returned error): drop a stale connection-lost toast. An ok revalidated the pages, so only a returned error can owe a refresh.
      const refreshOwed = noteServerReached()
      if (res.error) {
        toast.error(res.error)
        if (res.stale || res.uncertain || refreshOwed) await safeRefresh()   // busy stays set until the probe decides
        return false
      }
      toast.success(success)
      return true
    } catch (e) {
      addBreadcrumbLazy('action.rejected', breadcrumb)
      toast.error(actionFailureText(e, maybeDoneText(verb, done)))
      if (!isSignedOutRejection(e)) await safeRefresh()   // busy stays set until the probe decides
      return false
    } finally { setBusy(false) }
  }
  return { busy, run }
}

/** Undo a promise or collected mark: the supervisor who marked it, or HR. */
export function UndoPromiseButton({ ledgerId, kind, label }: { ledgerId: number; kind: 'will_submit' | 'collected'; label?: string }) {
  const [open, setOpen] = useState(false)
  const { busy, run } = useRunner('Undo', 'undone', 'doc201:undo-promise')
  const what = kind === 'collected' ? 'the "original collected" mark' : 'this due date'
  return (
    <>
      <button type="button" disabled={busy} onClick={() => setOpen(true)} className={`inline-flex items-center text-[12px] font-medium text-red-600 hover:underline disabled:opacity-50 ${TAP_MD}`}>
        {label ?? 'Undo'}
      </button>
      <ConfirmActionDialog
        open={open} onOpenChange={setOpen} title="Undo?" pending={busy} confirmLabel="Undo" pendingLabel="Undoing…"
        description={`This removes ${what}. The history keeps a record of it.`}
        onConfirm={async () => { if (await run(() => undoPromiseRow(ledgerId), 'Undone.')) setOpen(false) }}
      />
    </>
  )
}

/** HR "Confirm received" on a row whose paper is with a supervisor: today + "via <supervisor>", same lane, generation CAS. */
export function ConfirmReceivedButton({ row, today }: { row: CopyStatusRow; today: string }) {
  const [open, setOpen] = useState(false)
  const { busy, run } = useRunner('Record', 'recorded', 'doc201:confirm-received')
  const input = confirmReceivedInput(row, today)
  if (!input) return null
  const who = row.collected_by_name?.trim() || 'the supervisor'
  return (
    <>
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setOpen(true)}>Confirm received</Button>
      <ConfirmActionDialog
        open={open} onOpenChange={setOpen} title="Confirm received?" pending={busy} confirmLabel="Confirm received" pendingLabel="Saving…"
        description={`Record the original as received today (${formatShortDatePHT(today, { year: true })}), handed over by ${who}.`}
        onConfirm={async () => { if (await run(() => recordHardCopy(input), 'Hard copy recorded.')) setOpen(false) }}
      />
    </>
  )
}

/** "Promise from the renewal submitted 6 Nov (expiry 1 May 2027); record now says 1 Jun 2027 — Keep · Cancel". */
export function PromiseMismatchPrompt({ ledgerId, submittedAt, promisedExpiry, recordExpiry }: {
  ledgerId: number; submittedAt: string | null; promisedExpiry: string | null; recordExpiry: string | null
}) {
  const { busy, run } = useRunner('Save', 'saved', 'doc201:resolve-mismatch')
  const decide = (d: 'keep' | 'cancel') => run(() => resolvePromiseMismatch(ledgerId, d), d === 'keep' ? 'Due date kept.' : 'Due date cancelled.')
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-2 text-xs text-amber-900" role="group" aria-label="Due date needs a decision">
      <span>{mismatchPromptText({ submittedAt, promisedExpiry, recordExpiry })} —</span>
      <button type="button" disabled={busy} onClick={() => void decide('keep')} className="font-semibold underline disabled:opacity-50">Keep</button>
      <span aria-hidden="true">·</span>
      <button type="button" disabled={busy} onClick={() => void decide('cancel')} className="font-semibold underline disabled:opacity-50">Cancel</button>
    </div>
  )
}

/** HR: paper received for a rejected / withdrawn renewal -- return it to the guard, or carry it to the guard's new submission. */
export function CancelledPaperList({ rows }: { rows: CancelledPaperRow[] }) {
  const { busy, run } = useRunner('Carry', 'carried', 'doc201:carry-resubmission')
  const [busyId, setBusyId] = useState<string | null>(null)
  if (rows.length === 0) return <p className="text-sm text-gray-500">No paper is waiting for a rejected or withdrawn renewal.</p>
  return (
    <ul className="divide-y divide-gray-100 rounded-md border border-gray-200 bg-white" aria-label="Paper received for a rejected or withdrawn renewal">
      {rows.map((r) => {
        const holder = r.possession === 'with_supervisor'
          ? `with ${r.collected_by_name?.trim() || 'a supervisor'}${r.collected_on ? ` since ${formatShortDatePHT(r.collected_on)}` : ''}`
          : `received${r.hard_received_on ? ` ${formatShortDatePHT(r.hard_received_on)}` : ''} by HR`
        return (
          <li key={`${r.submission_id}:${r.doc_key}`} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
            <span>
              <span className="font-medium">{r.guard_name ?? 'Guard'}</span> — {r.doc_label ?? r.doc_key}
              <span className="text-gray-500"> · renewal {r.submission_status}; original {holder}{r.already_carried ? ' · carried' : ''}</span>
            </span>
            {r.resubmission_id && !r.already_carried ? (
              <Button
                type="button" size="sm" variant="outline" disabled={busy && busyId === r.submission_id}
                onClick={async () => { setBusyId(r.submission_id); await run(() => carryToResubmission(r.submission_id, r.resubmission_id!), 'Carried to the new submission.'); setBusyId(null) }}
              >
                Carry to the new submission
              </Button>
            ) : !r.already_carried ? <span className="text-xs text-gray-500">Return the paper to the guard</span> : null}
          </li>
        )
      })}
    </ul>
  )
}

/** HR "Undo" of a hard-copy RECEIPT (a promise / collected mark has its own UndoPromiseButton): ConfirmActionDialog, then a 'cleared' row. */
export function UndoReceiptButton({ row }: { row: CopyStatusRow }) {
  const [open, setOpen] = useState(false)
  const { busy, run } = useRunner('Undo', 'undone', 'doc201:undo-receipt')
  if (row.hard_receipt_id == null) return null
  const lane = row.lane === 'pending'
    ? (row.submission_id ? { forSubmissionId: row.submission_id } : null)
    : (row.generation ? { expectedGeneration: row.generation } : null)
  if (!lane) return null
  const receiptId = row.hard_receipt_id
  return (
    <>
      <button type="button" disabled={busy} onClick={() => setOpen(true)} className="text-[12px] font-medium text-red-600 hover:underline disabled:opacity-50">Undo</button>
      <ConfirmActionDialog
        open={open} onOpenChange={setOpen} title="Undo the hard copy receipt?" pending={busy} confirmLabel="Undo" pendingLabel="Undoing…"
        description="The document goes back to hard copy missing. The history keeps a record of the receipt."
        onConfirm={async () => {
          const ok = await run(() => recordHardCopy({
            employeeId: row.employee_id, docKey: row.doc_key, action: 'cleared', clearsReceiptId: receiptId, expectedReceiptId: receiptId, ...lane,
          }), 'Receipt undone.')
          if (ok) setOpen(false)
        }}
      />
    </>
  )
}
