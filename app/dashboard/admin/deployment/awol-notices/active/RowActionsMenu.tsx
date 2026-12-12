'use client'

import { Fragment, useState, useTransition } from 'react'
import {
  FileText, Paperclip, Eye, Trash2, CheckCircle2, MailX,
  Printer, ArrowLeft, MapPin, RefreshCw, Link as LinkIcon, Send, Undo2, Gavel,
} from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { clearConfirmedCase } from '../actions'
import { copyAppLink } from '@/components/CopyLinkButton'
import type { ActiveRow } from './ActiveNoticesClient'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

/** What a menu item (or the row's main button) asks the page to do. The page owns every dialog and every server call. */
export type RowActionKind =
  | 'clear' | 'address' | 'discipline' | 'return' | 'writeOff' | 'removeProof'
  | 'upload' | 'viewLetter' | 'viewRemailLetter' | 'viewProof' | 'regenerate'
  | 'markDelivered' | 'queueRemail' | 'cancelRemail' | 'repair'
export type OnRowAction = (kind: RowActionKind, row: ActiveRow, noticeId?: string) => void

// ─── Leave type helpers ────────────────────────────────────────────────────────

const LEAVE_OPTIONS: { value: string; label: string }[] = [
  { value: 'on_vacation_leave',        label: 'Vacation Leave' },
  { value: 'on_sick_leave',            label: 'Sick Leave' },
  { value: 'on_emergency_leave',       label: 'Emergency Leave' },
  { value: 'on_maternity_leave',       label: 'Maternity Leave' },
  { value: 'on_paternity_leave',       label: 'Paternity Leave' },
  { value: 'on_201_completion_leave',  label: '201 Completion Leave' },
  { value: 'on_educational_leave',     label: 'Educational Leave' },
]

const FIELD = 'w-full rounded-md border border-input bg-background px-3 py-2 text-base md:text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-ring'

// ─── Clear Dialog (one instance, mounted by the page for the chosen row) ───────

export function ClearDialog({
  open,
  onOpenChange,
  caseId,
  onSaved,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  caseId: string
  /** Called after a successful save (dialog already closed): the caller's in-place refresh, never a page reload, which would discard another row's open draft. */
  onSaved: () => void
}) {
  const [leaveType, setLeaveType] = useState(LEAVE_OPTIONS[0].value)
  const [startDate, setStartDate] = useState('')
  const [endDate, setEndDate]     = useState('')
  const [reason, setReason]       = useState('')
  const [error, setError]         = useState<string | null>(null)
  const [, startTransition]       = useTransition()
  const [submitting, setSubmitting] = useState(false)

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!startDate) { setError('Start date is required.'); return }
    if (!endDate)   { setError('End date is required.'); return }
    if (reason.trim().length < 3) { setError('Reason must be at least 3 characters.'); return }
    setError(null)
    setSubmitting(true)
    startTransition(async () => {
      const res = await clearConfirmedCase({ caseId, leaveType, startDate, endDate, reason: reason.trim() })
      setSubmitting(false)
      if (!res.ok) { setError(res.error); return }
      onOpenChange(false)
      onSaved()
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Clear: guard was on leave</DialogTitle>
          <DialogDescription>
            File a corrective leave movement. This will close the AWOL case with outcome &ldquo;cleared&rdquo;.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4 pt-2">
          <div>
            <label className="block text-sm font-medium text-foreground mb-1">Leave type</label>
            <select
              value={leaveType}
              onChange={(e) => setLeaveType(e.target.value)}
              className={`${FIELD} ${TAP_SELECT_MD}`}
            >
              {LEAVE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-sm font-medium text-foreground mb-1">Start date</label>
              <input
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                required
                className={`${FIELD} ${TAP_MD}`}
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-foreground mb-1">End date</label>
              <input
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                required
                className={`${FIELD} ${TAP_MD}`}
              />
            </div>
          </div>
          <div>
            <label className="block text-sm font-medium text-foreground mb-1">Reason</label>
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={3}
              placeholder="Explain why this case is being cleared…"
              className={`${FIELD} resize-none ${TAP_MD}`}
            />
          </div>
          {error && (
            <p className="text-sm text-destructive">{error}</p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} className={TAP_MD}>
              Cancel
            </Button>
            <Button type="submit" disabled={submitting} className={TAP_MD}>
              {submitting ? 'Saving…' : 'Clear case'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

// ─── RowActionsMenu ────────────────────────────────────────────────────────────

/** The "Action ···" menu only. Dialogs, the proof file picker and every server call live in ActiveNoticesClient (one
 *  instance for the whole list); an item just says which action, for which row and notice. */
export default function RowActionsMenu({ row, canEdit, onAction, busy = false }: {
  row: ActiveRow
  /** Deployment edit right: false keeps only the read items (copy link, view/reprint). */
  canEdit: boolean
  onAction: OnRowAction
  /** A row action or bulk run is in flight: the items that call the server are disabled (the page would otherwise drop the click). */
  busy?: boolean
}) {
  // Keeps the menu open under the dialog the page is about to mount (same as the row-mounted dialogs did).
  const open = (kind: RowActionKind, noticeId?: string) => (e: Event) => {
    e.preventDefault()
    onAction(kind, row, noticeId)
  }
  const run = (kind: RowActionKind, noticeId?: string) => () => onAction(kind, row, noticeId)

  function handleGuardReportedBack() {
    // RBTD is a normally-selectable type in "+ New Movement" now, so the
    // deep-link only needs to prefill the guard + type — no unlock flag.
    window.location.href = `/dashboard/admin/deployment/guard-movement?new=${row.employeeId}&type=request_back_to_duty`
  }

  const ordinals = ['1st', '2nd', '3rd', '4th']

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          aria-label={`Action ··· for ${row.name}`}
          className={TAP_MD}
        >
          Action ···
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="end" className="w-60">
        {/* Case-level actions */}
        {canEdit && (
          <>
            <DropdownMenuItem onClick={handleGuardReportedBack}>
              <ArrowLeft className="w-3.5 h-3.5 mr-2" />
              Guard reported back
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={open('clear')}>
              <CheckCircle2 className="w-3.5 h-3.5 mr-2" />
              Clear: guard was on leave
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={open('address')}>
              <MapPin className="w-3.5 h-3.5 mr-2" />
              Edit mailing address
            </DropdownMenuItem>
          </>
        )}
        <DropdownMenuItem onClick={() => copyAppLink(`/dashboard/admin/deployment/awol-notices/active?employeeId=${row.employeeId}`, 'Case link')}>
          <LinkIcon className="w-3.5 h-3.5 mr-2" />
          Copy case link
        </DropdownMenuItem>
        {row.linkedIas ? (
          <DropdownMenuItem
            onClick={() => window.open(`/dashboard/admin/discipline-cases?case=${row.linkedIas!.id}`, '_blank', 'noopener')}
          >
            <Gavel className="w-3.5 h-3.5 mr-2" />
            View discipline case
          </DropdownMenuItem>
        ) : canEdit && (
          // fileDisciplineCase gates on requireAdminSectionEdit('deployment'), the same right as canEdit.
          <DropdownMenuItem onSelect={open('discipline')}>
            <Gavel className="w-3.5 h-3.5 mr-2" />
            File discipline case
          </DropdownMenuItem>
        )}

        {/* Per-notice blocks */}
        {row.noticeItems.map((notice, idx) => (
          <Fragment key={notice.id}>
            <DropdownMenuSeparator />
            <div className="px-2 py-1 text-xs font-semibold text-muted-foreground select-none">
              {ordinals[idx] ?? `Notice ${notice.sequence}`} notice
            </div>

            {notice.pdfPath && (
              <DropdownMenuItem disabled={busy} onClick={run('viewLetter', notice.id)}>
                <FileText className="w-3.5 h-3.5 mr-2" />
                View letter PDF
              </DropdownMenuItem>
            )}

            {canEdit && notice.batchId && notice.pdfPath && (
              <DropdownMenuItem disabled={busy} onClick={run('regenerate', notice.id)}>
                <RefreshCw className="w-3.5 h-3.5 mr-2" />
                Rebuild the letter PDF
              </DropdownMenuItem>
            )}

            {canEdit && (
              <DropdownMenuItem disabled={busy} onClick={run('upload', notice.id)}>
                <Paperclip className="w-3.5 h-3.5 mr-2" />
                {notice.proofPath ? 'Replace delivery proof' : 'Upload delivery proof'}
              </DropdownMenuItem>
            )}

            {notice.proofPath && (
              <DropdownMenuItem disabled={busy} onClick={run('viewProof', notice.id)}>
                <Eye className="w-3.5 h-3.5 mr-2" />
                View proof
              </DropdownMenuItem>
            )}

            {canEdit && notice.proofPath && (
              <DropdownMenuItem
                onSelect={open('removeProof', notice.id)}
                className="text-destructive focus:text-destructive focus:bg-destructive/10"
              >
                <Trash2 className="w-3.5 h-3.5 mr-2" />
                Remove proof
              </DropdownMenuItem>
            )}

            {canEdit && (
              <>
                <DropdownMenuItem onSelect={open('markDelivered', notice.id)}>
                  <CheckCircle2 className="w-3.5 h-3.5 mr-2" />
                  Mark delivered
                </DropdownMenuItem>

                <DropdownMenuItem
                  disabled={busy}
                  onSelect={open('return', notice.id)}
                  className="text-warning-fg focus:text-warning-fg focus:bg-warning-bg"
                >
                  <MailX className="w-3.5 h-3.5 mr-2" />
                  Mark returned
                </DropdownMenuItem>
              </>
            )}

            {canEdit && notice.deliveryStatus === 'returned' && !notice.activeRemailId && (
              <DropdownMenuItem disabled={busy} onClick={run('queueRemail', notice.id)}>
                <Send className="w-3.5 h-3.5 mr-2" />
                Queue re-mail
              </DropdownMenuItem>
            )}

            {canEdit && notice.activeRemailId && (
              <DropdownMenuItem
                disabled={busy}
                onClick={run('cancelRemail', notice.id)}
                className="text-destructive focus:text-destructive focus:bg-destructive/10"
              >
                <Undo2 className="w-3.5 h-3.5 mr-2" />
                Cancel re-mail
              </DropdownMenuItem>
            )}

            {canEdit && notice.deliveryStatus === 'returned' && !notice.activeRemailId && (
              <DropdownMenuItem
                disabled={busy}
                onSelect={open('writeOff', notice.id)}
                className="text-warning-fg focus:text-warning-fg focus:bg-warning-bg"
              >
                <MailX className="w-3.5 h-3.5 mr-2" />
                Stop chasing this letter…
              </DropdownMenuItem>
            )}

            {notice.remailPdfPath && (
              <DropdownMenuItem disabled={busy} onClick={run('viewRemailLetter', notice.id)}>
                <FileText className="w-3.5 h-3.5 mr-2" />
                View re-mail PDF
              </DropdownMenuItem>
            )}

            {notice.batchId && (
              <DropdownMenuItem onClick={() => window.open(`/api/awol/transmittal/${notice.batchId}`, '_blank')}>
                <Printer className="w-3.5 h-3.5 mr-2" />
                Print the mailing list
              </DropdownMenuItem>
            )}
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
