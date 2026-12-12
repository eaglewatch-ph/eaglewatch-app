'use client'

// Lazy-loaded popup that shows the Assignment Order backing an arrival obligation.
// Opens as a Dialog instead of navigating to the full guard-movement editor.
// Data is fetched on open (only on first interaction) so the queue table stays lean.

import { useEffect, useState } from 'react'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogClose,
} from '@/components/ui/dialog'
import { fmtDate } from '@/lib/movements/format'
import { statusPill } from '@/components/admin/queue-page/tokens'
import { StatusChip } from '@/components/ui/status-chip'
import { Button } from '@/components/ui/button'
import { getArrivalAoDetails, type ArrivalAoDetails } from './ao-actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { actionFailureText } from '@/lib/ui/failure-text'

type AoData = ArrivalAoDetails

type Props = {
  open: boolean
  onClose: () => void
  movementId: string
  guardId: string
  guardName: string
  guardCode: string | null
  detachmentId: string | null
  detachmentName: string | null
}

function Field({ label, value }: { label: string; value: React.ReactNode }) {
  const isEmpty = value === null || value === undefined || value === ''
  return (
    <div>
      <p className="text-xs font-medium text-muted-foreground uppercase tracking-wider">{label}</p>
      <div className="text-sm text-foreground mt-0.5">
        {isEmpty ? <span className="text-muted-foreground">—</span> : value}
      </div>
    </div>
  )
}

export default function AoPopup({
  open,
  onClose,
  movementId,
  guardId,
  guardName,
  guardCode,
  detachmentId,
  detachmentName,
}: Props) {
  const [data, setData] = useState<AoData | null>(null)
  const [loading, setLoading] = useState(false)
  const [fetchError, setFetchError] = useState<string | null>(null)

  // Fetch on open; reset on close so the next open gets a fresh load.
  useEffect(() => {
    if (!open) {
      setData(null)
      setFetchError(null)
      return
    }
    let cancelled = false
    setLoading(true)
    ;(async () => {
      try {
        const res = await getArrivalAoDetails(movementId)
        if (cancelled) return
        if (res.ok) setData(res.data)
        else setFetchError(res.error)
      } catch (e) {
        if (!cancelled) setFetchError(actionFailureText(e, 'Could not load assignment order details.'))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [movementId, open])

  const status = data ? statusPill(data.review_status) : null
  const fullEditorHref = `/dashboard/admin/deployment/guard-movement/${movementId}`

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose() }}>
      <DialogContent className="max-h-[85dvh] max-w-lg overflow-y-auto p-0">
        <DialogHeader className="px-4 pt-4 space-y-1 text-left">
          <div className="flex items-center gap-2 flex-wrap">
            <StatusChip tone="info">Assignment order</StatusChip>
            {status && <StatusChip tone="neutral">{status.label}</StatusChip>}
          </div>
          <DialogTitle className="text-base mt-1">
            <a
              href={`/dashboard/admin/human-resources/employees/${guardId}`}
              className={cn(TAP_MD, 'inline-flex items-center md:inline text-link hover:underline')}
            >
              {guardName}
            </a>
          </DialogTitle>
          <p className="text-xs text-muted-foreground">
            {guardCode && <span className="font-mono">{guardCode} · </span>}
            {detachmentId ? (
              <a
                href={`/dashboard/admin/clients/detachments/${detachmentId}`}
                className={cn(TAP_MD, 'inline-flex items-center md:inline text-link hover:underline')}
              >
                {detachmentName ?? '—'}
              </a>
            ) : (
              detachmentName ?? '—'
            )}
          </p>
        </DialogHeader>

        <div className="px-4 pb-2">
          {loading && (
            <div className="py-6 text-center text-sm text-muted-foreground">Loading…</div>
          )}

          {fetchError && (
            <div className="py-4 text-sm text-danger-fg">{fetchError}</div>
          )}

          {!loading && !fetchError && data && (
            <div className="space-y-3 mt-2">
              <div className="grid grid-cols-2 gap-3">
                <Field label="Start date" value={fmtDate(data.effective_date)} />
                <Field label="End date" value={fmtDate(data.expected_return)} />
              </div>

              <Field
                label="Shift"
                value={
                  data.shift === 'DS' ? 'Day Shift'
                  : data.shift === 'NS' ? 'Night Shift'
                  : null
                }
              />

              <Field
                label="Notes"
                value={
                  data.notes?.trim()
                    ? <p className="whitespace-pre-wrap break-words">{data.notes}</p>
                    : null
                }
              />

              {data.reviewer_notes?.trim() && (
                <Field
                  label="Reviewer remarks"
                  value={<p className="whitespace-pre-wrap break-words">{data.reviewer_notes}</p>}
                />
              )}

              <div className="border-t pt-3 space-y-2">
                <Field
                  label="Filed"
                  value={
                    <span>
                      <PhtDateTime value={data.created_at} preset="medium" />
                      {data.supervisor_name ? <span className="text-muted-foreground"> · {data.supervisor_name}</span> : null}
                    </span>
                  }
                />
                {data.reviewed_at && (
                  <Field
                    label="Reviewed"
                    value={
                      <span>
                        <PhtDateTime value={data.reviewed_at} preset="medium" />
                        {data.reviewer_name ? <span className="text-muted-foreground"> · {data.reviewer_name}</span> : null}
                      </span>
                    }
                  />
                )}
              </div>
            </div>
          )}

          {!loading && !fetchError && !data && (
            <div className="py-4 text-sm text-muted-foreground">No details available.</div>
          )}
        </div>

        {/* Action links */}
        <div className="px-4 pb-4 flex flex-col gap-2 mt-1">
          {/* View AO opens the formal rendered order (letterhead + signatures)
              for reading — `?view=1` suppresses the auto-print dialog. Print AO
              opens the same document and pops the print dialog immediately. */}
          {/* [X1] a system-filed order (roster import / stale-leave sweep) has no paperwork to view or print. */}
          {!data?.systemFiled && (
          <>
          <Button asChild className={TAP_MD}>
            <a className={TAP_MD} href={`${fullEditorHref}/print?view=1`} target="_blank" rel="noopener noreferrer">View assignment order</a>
          </Button>
          <Button asChild variant="outline" className={TAP_MD}>
            <a className={TAP_MD} href={`${fullEditorHref}/print`} target="_blank" rel="noopener noreferrer">Print assignment order</a>
          </Button>
          </>
          )}
          <Button asChild variant="outline" className={TAP_MD}><a className={TAP_MD} href={fullEditorHref}>Open full editor</a></Button>
          {detachmentId && (
            <Button asChild variant="outline" className={TAP_MD}>
              <a className={TAP_MD} href={`/dashboard/admin/manhour/dmc?det=${detachmentId}`}>View DMC{detachmentName ? ` — ${detachmentName}` : ''}</a>
            </Button>
          )}
          <DialogClose asChild>
            <Button type="button" variant="secondary" className={TAP_MD}>Close</Button>
          </DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  )
}
