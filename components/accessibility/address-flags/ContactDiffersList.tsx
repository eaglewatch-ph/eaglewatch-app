'use client'

// The "Contact differs from old site" list of the Flags tab: guards whose number on file is not the one the old site shows, where the number on file came from,
// whether the next roster import keeps it, and a one-click "Use old site's number" (confirm dialog, then a server action that re-checks everything).
import { useState } from 'react'
import { toast } from 'sonner'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { StatusChip } from '@/components/ui/status-chip'
import RowMenu, { type RowMenuItem } from '@/components/admin/list/RowMenu'
import { profileHref } from '@/app/dashboard/admin/deployment/accessibility/accessibility-columns'
import { applyOldSiteContactNumber } from '@/app/dashboard/admin/address-flags/contact-actions'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import { CONTACT_SOURCE_LABELS, type ContactDiffRow } from '@/lib/accessibility/contact-differs/types'

export const CONTACT_DIFF_HINT = "Fix the number on the old site and the row clears after the next import, or use the old site's number here. Numbers you or the guard confirmed are kept by the import; the rest are replaced by the old site's."

const muted = 'text-muted-foreground'

export default function ContactDiffersList({ rows, canEdit, canViewEmployees }: { rows: ContactDiffRow[]; canEdit: boolean; canViewEmployees: boolean }) {
  const safeRefresh = useSafeRefresh()
  const [targetId, setTargetId] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const target = targetId === null ? null : rows.find((r) => r.employeeId === targetId) ?? null

  async function confirm() {
    if (!target) return
    setPending(true)
    try {
      const r = await applyOldSiteContactNumber({ employeeId: target.employeeId, seenAppNumber: target.appNumber, seenOldNumber: target.oldSiteNumber })
      // The server answered: a returned refusal revalidates nothing, so a refresh an earlier rejected attempt left owed runs here.
      const owed = noteServerReached()
      if ('error' in r) {
        toast.error(r.error)
        if (owed) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        setTargetId(null)
        return
      }
      toast.success("Contact number updated to the old site's number.")
      setTargetId(null)
    } catch (e) {
      if (isNextRedirect(e)) return // navigation in progress: no message
      addBreadcrumbLazy('action.rejected', 'accessibility:contact-use-old-site')
      toast.error(actionFailureText(e, maybeDoneText('Update', 'updated')))
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    } finally { setPending(false) }
  }

  const rowButton = (r: ContactDiffRow) => (canEdit
    ? <Button type="button" aria-label={`Use the old site's number for ${r.guardName ?? r.guardCode ?? 'guard'}`} className={TAP_MD} onClick={() => setTargetId(r.employeeId)}>{"Use old site's number"}</Button>
    : null)
  const menu = (r: ContactDiffRow) => {
    if (!canViewEmployees) return null
    const items: RowMenuItem[] = [{ key: 'profile', label: 'Open profile', href: profileHref(r.employeeId) }]
    return <RowMenu who={r.guardName ?? r.guardCode ?? 'guard'} items={items} />
  }
  const columns: RTColumn<ContactDiffRow>[] = [
    { id: 'guard', label: 'Guard', card: 'name', render: (r) => <span className="font-medium text-foreground">{r.guardName ?? '—'}</span> },
    { id: 'guard_code', label: 'Guard code', card: 'code', render: (r) => <span className="font-mono text-xs">{r.guardCode ?? '—'}</span> },
    { id: 'detachment', label: 'Detachment', card: 'fact', render: (r) => <span className="break-words">{r.detachmentName ?? 'No detachment'}</span> },
    { id: 'app', label: 'Number on file', render: (r) => <span className="font-mono text-sm tabular-nums">{r.appNumber}</span> },
    {
      id: 'source', label: 'Where it came from',
      render: (r) => (
        <div className="min-w-0 break-words text-sm">
          <p className="text-foreground">{CONTACT_SOURCE_LABELS[r.source]}</p>
          {r.sourceAt && <p className={`text-xs ${muted}`}><PhtDate instant={r.sourceAt} /></p>}
        </div>
      ),
    },
    {
      id: 'old', label: 'Old site', card: 'chip',
      render: (r) => (
        <div className="min-w-0 text-sm">
          <p className="font-mono tabular-nums text-foreground">{r.oldSiteNumber}</p>
          <p className={`text-xs ${muted}`}>Exported <PhtDate ymd={r.exportDay} /></p>
        </div>
      ),
      cardRender: (r) => <StatusChip tone={r.willKeep ? 'info' : 'warning'} className="max-w-full whitespace-normal break-words">{r.oldSiteNumber} on the old site, exported <PhtDate ymd={r.exportDay} /></StatusChip>,
    },
    {
      id: 'next', label: 'Next import',
      render: (r) => (r.willKeep
        ? <StatusChip tone="info">Keeps the number on file</StatusChip>
        : <StatusChip tone="warning" icon="attention">Replaces it with the old site&apos;s</StatusChip>),
    },
    {
      id: 'actions', label: 'Actions', card: 'mainAction', pinEnd: '12rem', align: 'right', thClassName: 'px-2', tdClassName: 'px-2',
      render: (r) => <div className="flex items-center justify-end gap-2">{rowButton(r)}{menu(r)}</div>,
      cardRender: (r) => rowButton(r),
    },
    { id: 'menu', label: 'Action menu', card: 'menu', tableHidden: true, render: (r) => menu(r) },
  ]

  return (
    <>
      <p className={`mb-3 text-sm ${muted}`}>{CONTACT_DIFF_HINT}</p>
      <ResponsiveTable
        columns={columns}
        rows={rows}
        rowKey={(r) => r.employeeId}
        cardVariant="list"
        rowPadClass="py-3"
        tableMinWidth="1100px"
        emptyState={<EmptyState kind="nothing-yet" message="Every contact number matches the old site's." />}
      />
      <ConfirmActionDialog
        open={target !== null}
        onOpenChange={(o) => { if (!o && !pending) setTargetId(null) }}
        title="Use the old site's number?"
        description={target ? `${target.guardName ?? target.guardCode ?? 'This guard'}: replace ${target.appNumber} with ${target.oldSiteNumber}. The change is recorded in the employee's edit history.` : ''}
        confirmLabel="Use old site's number"
        pendingLabel="Saving..."
        pending={pending}
        onConfirm={() => { void confirm() }}
      />
    </>
  )
}
