'use client'

// Phone-first stacked cards — one per grid doc type. Deliberately NOT
// GuardDocGrid (that's a multi-guard chase table; one guard's own page is a
// different job). Status chips reuse classifyExpiry buckets computed
// server-side; submit reuses RenewalSubmitDialog with the self-scoped action.

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogClose } from '@/components/ui/dialog'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import RenewalSubmitDialog, { type RenewalTarget } from '@/components/doc201/RenewalSubmitDialog'
import type { Doc201GridKey, DocExpiryState } from '@/lib/doc201/expiry'
import { submitMyDoc201Renewal, loadMyRenewalAddress, withdrawMyDoc201Renewal, getMyRecordScanUrl, getMySubmissionScanUrl } from './actions'
import { TAP_ALWAYS, TAP_ICON_ALWAYS } from '@/lib/ui/tap-target'
import CopyBadgeStrip from '@/components/doc201/CopyBadgeStrip'
import ScanHistoryPanel from '@/components/doc201/ScanHistoryPanel'
import { guardCopySentence, type ScanHistoryEntry } from '@/lib/doc201/copy-view'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export type MyDocRow = {
  docKey: Doc201GridKey
  label: string
  expiry: string | null
  state: DocExpiryState | null
  daysUntil: number | null
  hasRecordScan: boolean
  pending: { id: string; proposedExpiry: string } | null
  rejected: { id: string; reason: string | null; decidedAt: string | null } | null
  /** The guard's own hard / soft copy projection rows for this document (both lanes), absent when unavailable. */
  copy?: CopyStatusRow[]
  /** The guard's own previous scans of this document (view only). */
  scans?: ScanHistoryEntry[]
}

/** Date-only string (e.g. expiry, proposedExpiry) — noon-UTC anchor keeps
 *  the calendar day stable regardless of host timezone (invariant #5). */
function fmtDate(d: string | null): string {
  if (!d) return '—'
  return new Date(`${d}T12:00:00Z`).toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'Asia/Manila' })
}

/** Real timestamp (e.g. decidedAt) — no noon anchor; timeZone alone is
 *  enough since the value already carries a real instant. Matches
 *  ExpiringFilesView.tsx's fmtDateTime exactly. */
function fmtDateTime(iso: string): string {
  return new Date(iso).toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'Asia/Manila' })
}

function StatusChip({ row }: { row: MyDocRow }) {
  if (row.pending) return <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold bg-blue-50 text-blue-700 whitespace-nowrap">Renewal pending</span>
  if (row.rejected) return <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold bg-red-100 text-red-700 whitespace-nowrap">Rejected</span>
  if (row.state === 'expired') return <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold bg-red-100 text-red-700 whitespace-nowrap">Expired</span>
  if (row.state === 'expiring') return <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold bg-amber-100 text-amber-700 whitespace-nowrap">Expiring soon</span>
  if (row.state === 'ok') return <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold bg-green-100 text-green-700 whitespace-nowrap">Valid</span>
  return <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold bg-gray-100 text-gray-500 whitespace-nowrap">Not on file</span>
}

export default function MyDocumentsList({ rows, employeeId, employeeName, today }: {
  rows: MyDocRow[]
  employeeId: string
  employeeName: string
  /** Server PHT day: the "I'll bring the original by" picker's default and bounds derive from it (invariant #5). */
  today: string
}) {
  const safeRefresh = useSafeRefresh()
  const [target, setTarget] = useState<RenewalTarget | null>(null)
  const [withdrawing, setWithdrawing] = useState<MyDocRow | null>(null)
  const [preview, setPreview] = useState<{ url: string; name: string } | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  async function openScan(kind: 'record' | 'submission', row: MyDocRow) {
    setBusyKey(`${kind}:${row.docKey}`)
    try {
      const res = kind === 'record'
        ? await getMyRecordScanUrl(row.docKey)
        : await getMySubmissionScanUrl((row.pending ?? row.rejected)!.id)
      if ('error' in res) { setMessage(res.error); return }
      setPreview({ url: res.url, name: row.label })
    } finally { setBusyKey(null) }
  }

  async function onWithdraw() {
    if (!withdrawing?.pending) return
    // AlertDialogAction is a Radix Close under the hood, so the confirm
    // dialog closes synchronously on click, before this await resolves.
    // Track busy on the row's own key (shared with openScan) so the card's
    // Withdraw button stays disabled + "Working…" for the full round trip —
    // matches ExpiringFilesView's busyId pattern for the same action.
    const { docKey, pending } = withdrawing
    setWithdrawing(null)
    setBusyKey(`withdraw:${docKey}`)
    // withdrawMyDoc201Renewal no longer revalidatePath()s: this handler is the one repaint.
    // success -> x1 (safe refresh, awaited before the row unlocks); returned { error } -> x1 only for a stale-list conflict (gone / already decided);
    // a REJECTED call may follow a committed withdraw -> message + breadcrumb + one refresh through useSafeRefresh
    // (a bare refresh after a failed request hard-reloads the page). Busy is cleared in finally so a rejection never
    // leaves the card on "Working…". A returned error that left the list right still repaints once when an earlier
    // rejected withdraw left a refresh owed (noteServerReached).
    let repaint = false
    try {
      const res = await withdrawMyDoc201Renewal(pending.id)
      // The server answered (ok or a returned error): drop a stale connection-lost toast. A returned error revalidated nothing, so a refresh an earlier rejected call owed runs now.
      const refreshOwed = noteServerReached()
      if ('error' in res) {
        setMessage(res.error)
        if (res.stale === true || refreshOwed) repaint = true
        return
      }
      setMessage('Submission withdrawn. You can submit a new one any time.')
      repaint = true
    } catch (e) {
      if (isNextRedirect(e)) return // navigation in progress
      addBreadcrumbLazy('action.rejected', 'doc201:my-renewal-withdraw')
      setMessage(actionFailureText(e, 'Withdraw failed — check your connection and try again. The submission may already be withdrawn.'))
      repaint = !isSignedOutRejection(e) // signed out: a re-read is a session-less GET to /login (#2066)
    } finally {
      // The refresh (success, a stale-list conflict, a rejection or an owed one) is decided here; busy stays set until it settles.
      if (repaint) await safeRefresh()
      setBusyKey(null)
    }
  }

  return (
    <div className="space-y-2">
      {message && (
        <div className="rounded-md bg-blue-50 border border-blue-200 text-blue-800 text-sm px-3 py-2 flex justify-between gap-3" role="status">
          <span>{message}</span>
          <button type="button" aria-label="Dismiss message"
            className={`text-blue-500 hover:text-blue-800 p-2 -m-0.5 ${TAP_ICON_ALWAYS}`} onClick={() => setMessage(null)}>✕</button>
        </div>
      )}

      {rows.map((row) => (
        <div key={row.docKey} className="bg-white border border-gray-200 rounded-lg p-3 space-y-2">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="font-medium text-gray-900">{row.label}</div>
              <div className="text-sm text-gray-500 tabular-nums">
                {row.expiry ? <>Expires {fmtDate(row.expiry)}{row.state === 'expired' && row.daysUntil != null ? ` · ${-row.daysUntil}d overdue` : ''}</> : 'No expiry on record'}
              </div>
            </div>
            <StatusChip row={row} />
          </div>

          {row.copy && row.copy.length > 0 && (
            <div className="space-y-1" data-testid="my-copy-status">
              <CopyBadgeStrip rows={row.copy} today={today} />
              {row.copy.map((r) => {
                const sentence = guardCopySentence(r, today)
                return sentence ? <p key={`${r.lane}:${r.submission_id ?? ''}`} className="text-xs text-gray-600">{sentence}</p> : null
              })}
            </div>
          )}
          {row.scans && row.scans.length > 0 && <ScanHistoryPanel entries={row.scans} canPurge={false} />}

          {row.pending && (
            <p className="text-xs text-blue-700 bg-blue-50 rounded px-2 py-1.5">
              Awaiting admin review — proposed expiry {fmtDate(row.pending.proposedExpiry)}. You&apos;ll get a message here when it&apos;s decided.
            </p>
          )}
          {!row.pending && !row.rejected && row.expiry && !row.hasRecordScan && (
            <p className="text-xs text-gray-400">
              No scanned copy on file yet — a copy is saved when a renewal is approved.
            </p>
          )}
          {!row.pending && row.rejected?.reason && (
            <p className="text-xs text-red-700 bg-red-50 rounded px-2 py-1.5">
              Rejected{row.rejected.decidedAt ? ` (${fmtDateTime(row.rejected.decidedAt)})` : ''}: {row.rejected.reason} — fix and resubmit.
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            {!row.pending && (
              <Button size="default" className={`${TAP_ALWAYS} flex-1 sm:flex-none`}
                onClick={() => setTarget({ guardId: employeeId, guardName: employeeName, docKey: row.docKey, currentExpiry: row.expiry })}>
                {/* Most guards' first act is FIRST-TIME filing (the register is
                    scan-empty) — "renew" a doc that isn't on file reads as
                    "renew what?" */}
                {row.expiry || row.hasRecordScan ? 'Submit renewal' : 'Submit document'}
              </Button>
            )}
            {row.pending && (
              <Button size="default" variant="outline" className={`${TAP_ALWAYS} flex-1 sm:flex-none`}
                disabled={busyKey === `withdraw:${row.docKey}`}
                onClick={() => setWithdrawing(row)}>
                {busyKey === `withdraw:${row.docKey}` ? 'Working…' : 'Withdraw'}
              </Button>
            )}
            {(row.pending || row.rejected) && (
              <Button size="default" variant="outline" className={TAP_ALWAYS}
                disabled={busyKey === `submission:${row.docKey}`}
                onClick={() => openScan('submission', row)}>
                {busyKey === `submission:${row.docKey}` ? 'Opening…' : 'View submitted scan'}
              </Button>
            )}
            {row.hasRecordScan && (
              <Button size="default" variant="ghost" className={TAP_ALWAYS}
                disabled={busyKey === `record:${row.docKey}`}
                onClick={() => openScan('record', row)}>
                {busyKey === `record:${row.docKey}` ? 'Opening…' : 'View scan on record'}
              </Button>
            )}
          </div>
        </div>
      ))}

      <RenewalSubmitDialog target={target} onClose={() => setTarget(null)} actions={{ submit: submitMyDoc201Renewal, loadAddress: loadMyRenewalAddress }}
        hardCopy={{ audience: 'guard', today }}
        onSubmitted={() => setMessage("Received — an admin will check it. You'll get a message here when it's decided.")} />

      {/* Withdraw confirm */}
      <AlertDialog open={!!withdrawing} onOpenChange={(o) => { if (!o) setWithdrawing(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Withdraw this submission?</AlertDialogTitle>
            <AlertDialogDescription>
              {withdrawing ? `${withdrawing.label} — your submission is withdrawn right away and the document returns to its previous status. The uploaded scan is deleted within about 3 days. You can submit again any time.` : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className={TAP_ALWAYS}>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={onWithdraw} className={TAP_ALWAYS}>Withdraw</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Scan preview (RenewalsQueueClient pattern, simplified) */}
      <Dialog open={!!preview} onOpenChange={(o) => { if (!o) setPreview(null) }}>
        <DialogContent showCloseButton={false} aria-describedby={undefined}
          className="flex h-[90dvh] w-[96vw] max-w-3xl flex-col gap-0 p-0">
          <DialogHeader className="flex-row items-center justify-between gap-3 space-y-0 border-b px-4 py-2.5">
            <DialogTitle className="truncate text-sm font-medium">{preview?.name}</DialogTitle>
            <div className="flex shrink-0 items-center gap-2">
              {preview && (
                <a href={preview.url} target="_blank" rel="noopener noreferrer"
                  className={`inline-flex items-center gap-1 rounded border border-gray-300 px-2.5 py-1.5 text-xs text-gray-700 hover:bg-gray-50 ${TAP_ALWAYS}`}>
                  Open in new tab
                </a>
              )}
              <DialogClose className={`rounded p-2 -m-0.5 hover:bg-gray-100 ${TAP_ICON_ALWAYS}`} aria-label="Close preview">✕</DialogClose>
            </div>
          </DialogHeader>
          {preview && (
            <div className="min-h-0 flex-1 overflow-auto bg-gray-100 rounded-b-lg flex items-start justify-center p-4">
              {/* Signed URL may be a PDF; iframe handles both via browser viewers */}
              <iframe src={preview.url} title={preview.name} className="w-full h-full rounded bg-white" />
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
