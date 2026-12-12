'use client'

// "Hard / soft copies" card of the guard's HR profile (plan rev 2 UI item 3 + R7-1, R7-2, R8-2, R8-6, R9-3, R9-8). One entry per
// document (including LESC): the Soft + Hard badges of both lanes, the HR actions (Mark hard copy received, Undo, Record promise,
// Original collected on a supervisor's behalf, Confirm received, Keep / Cancel a flagged promise, Upload licence scan), the delivery
// state of the active promise, the receipt / promise history and "Previous scans (n)". Plain-data props only (RSC boundary); `today`
// is the server's PHT day.

import { useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import CopyBadgeStrip from '@/components/doc201/CopyBadgeStrip'
import HardCopyReceiptDialog, { type ReceiptDialogTarget } from '@/components/doc201/HardCopyReceiptDialog'
import PromiseDialog, { type PromiseDialogTarget } from '@/components/doc201/PromiseDialog'
import { ConfirmReceivedButton, PromiseMismatchPrompt, UndoPromiseButton, UndoReceiptButton } from '@/components/doc201/PromiseControls'
import ScanHistoryPanel from '@/components/doc201/ScanHistoryPanel'
import LescScanUploadButton from '@/components/doc201/LescScanUploadButton'
import type { CopyStatusRow, PromiseDeliveryRow } from '@/lib/doc201/copy-badges'
import { deliveryLine, ledgerLine, primaryRow, type LedgerEntry, type ScanHistoryEntry } from '@/lib/doc201/copy-view'

export type MismatchInfo = { submittedAt: string | null; promisedExpiry: string | null }

export default function Doc201CopyCard({
  employeeId, guardName, today, rows, ledger, scans, delivery, mismatch, canEdit, license, submittedAt,
}: {
  employeeId: string
  guardName: string
  today: string
  /** doc201_copy_status rows of this guard (both lanes). */
  rows: CopyStatusRow[]
  ledger: LedgerEntry[]
  scans: ScanHistoryEntry[]
  /** promise_id -> delivery state (HR only; empty when the helper is not deployed). */
  delivery: Record<string, PromiseDeliveryRow>
  /** ledger id -> flagged-promise context (loadMismatchContext). */
  mismatch: Record<string, MismatchInfo>
  /** HR with 201 edit rights: shows the action buttons (everyone else sees the badges and history only). */
  canEdit: boolean
  /** The Security License type + the licence version the page was rendered with (null = no licence on file). */
  license: { typeId: string | null; expiry: string | null; generation: string | null } | null
  submittedAt?: Record<string, string | null>
}) {
  const [receipt, setReceipt] = useState<ReceiptDialogTarget | null>(null)
  const [promiseT, setPromiseT] = useState<PromiseDialogTarget | null>(null)
  const [collectT, setCollectT] = useState<PromiseDialogTarget | null>(null)

  const docs = useMemo(() => {
    const order: string[] = []
    const by = new Map<string, CopyStatusRow[]>()
    for (const r of rows) {
      if (!by.has(r.doc_key)) { by.set(r.doc_key, []); order.push(r.doc_key) }
      by.get(r.doc_key)!.push(r)
    }
    return order.map((k) => ({ key: k, rows: by.get(k)!.sort((a, b) => (a.lane === b.lane ? 0 : a.lane === 'pending' ? -1 : 1)) }))
  }, [rows])

  if (docs.length === 0) return null
  const dialogTarget = (key: string, label: string): PromiseDialogTarget => ({ employeeId, docKey: key, docLabel: label, guardName })

  return (
    <section className="rounded-xl border border-gray-200 bg-white" aria-label="Hard and soft copies">
      <header className="border-b border-gray-200 bg-gray-50 px-4 py-3">
        <h2 className="text-sm font-semibold text-gray-800">Hard / soft copies</h2>
        <p className="text-xs text-gray-500">Soft = a scan of the current document is on file. Hard = HR holds the original.</p>
      </header>
      <ul className="divide-y divide-gray-100">
        {docs.map(({ key, rows: docRows }) => {
          const label = docRows[0].doc_label ?? key
          const primary = primaryRow(docRows)!
          const history = ledger.filter((e) => e.docKey === key)
          const docScans = scans.filter((s) => s.docKey === key)
          const holdsPaper = docRows.some((r) => r.lane_state === 'active' && r.possession === 'with_hr')
          const canMark = canEdit && primary.lane_state === 'active' && !holdsPaper
          const withGuard = primary.lane_state === 'active' && primary.possession === 'with_guard'
          return (
            <li key={key} className="space-y-1.5 px-4 py-3" data-doc={key}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium text-gray-900">{label}</span>
                <CopyBadgeStrip rows={docRows} today={today} />
              </div>

              {canEdit && (
                <div className="flex flex-wrap items-center gap-2">
                  {canMark && (
                    <Button type="button" size="sm" variant="outline"
                      onClick={() => setReceipt({ guardName, docLabel: label, rows: docRows.filter((r) => r.lane_state === 'active'), submittedAt })}>
                      Mark hard copy received
                    </Button>
                  )}
                  {withGuard && (
                    <>
                      <Button type="button" size="sm" variant="outline" onClick={() => setPromiseT(dialogTarget(key, label))}>Set due date</Button>
                      <Button type="button" size="sm" variant="outline" onClick={() => setCollectT(dialogTarget(key, label))}>Original collected</Button>
                    </>
                  )}
                  {key === 'lesc' && license?.typeId && license.expiry && (
                    <LescScanUploadButton
                      employeeId={employeeId} licenseTypeId={license.typeId} licenseExpiry={license.expiry}
                      licenseGeneration={license.generation} hasScan={docRows.some((r) => r.soft_state === 'current' || r.soft_state === 'old' || r.soft_state === 'unverified')}
                    />
                  )}
                </div>
              )}

              {docRows.filter((r) => r.lane_state === 'active').map((r) => {
                const laneWord = docRows.length > 1 ? (r.lane === 'pending' ? 'Renewal: ' : 'Current: ') : ''
                const dl = r.promise_id ? deliveryLine(delivery[r.promise_id]) : null
                const flagged = r.promise_version_check === 'mismatch' && r.promise_ledger_id != null ? mismatch[String(r.promise_ledger_id)] : undefined
                return (
                  <div key={`${r.lane}:${r.submission_id ?? ''}`} className="flex flex-wrap items-center gap-2 text-xs text-gray-600">
                    {laneWord && <span className="font-medium">{laneWord.trim()}</span>}
                    {r.possession === 'with_hr' && canEdit && <UndoReceiptButton row={r} />}
                    {r.possession === 'with_supervisor' && canEdit && <ConfirmReceivedButton row={r} today={today} />}
                    {r.possession !== 'with_hr' && r.promise_ledger_id != null && canEdit && (
                      <UndoPromiseButton ledgerId={r.promise_ledger_id} kind={r.promise_kind === 'collected' ? 'collected' : 'will_submit'} />
                    )}
                    {r.hard_note && <span>Note: {r.hard_note}</span>}
                    {dl && <span data-testid="delivery-state">{dl}</span>}
                    {flagged && canEdit && r.promise_ledger_id != null && (
                      <PromiseMismatchPrompt
                        ledgerId={r.promise_ledger_id} submittedAt={flagged.submittedAt} promisedExpiry={flagged.promisedExpiry} recordExpiry={r.expiry_date}
                      />
                    )}
                  </div>
                )
              })}

              {history.length > 0 && (
                <details className="text-xs">
                  <summary className="cursor-pointer text-gray-600 hover:underline">Receipt and due-date history ({history.length})</summary>
                  <ul className="mt-1 space-y-0.5 text-gray-600" aria-label="Receipt and due-date history">
                    {history.map((e) => (
                      <li key={e.id} className={e.undone || e.action === 'cleared' ? 'text-gray-400' : undefined}>
                        {e.undone ? <s>{ledgerLine(e)}</s> : ledgerLine(e)}{e.undone ? ' (undone)' : ''}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              <ScanHistoryPanel entries={docScans} canPurge={canEdit} />
            </li>
          )
        })}
      </ul>
      {canEdit && (
        <>
          <HardCopyReceiptDialog target={receipt} today={today} onClose={() => setReceipt(null)} />
          <PromiseDialog target={promiseT} mode="hr_promise" onClose={() => setPromiseT(null)} />
          <PromiseDialog target={collectT} mode="collected" onBehalf onClose={() => setCollectT(null)} />
        </>
      )}
    </section>
  )
}
