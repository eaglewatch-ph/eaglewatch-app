'use client'

// The "Old site differences" list of the Flags tab: one row per guard and differing field (contact number, civil status, address), the app's value and the old site's side
// by side, whether the next roster import keeps the app's value, and a row menu. "Use old site's value" (contact and civil status only, HR edit right) opens a confirm
// dialog, then a server action that re-checks everything. An address is show-only: the app's address is the newer one, so HR updates the old site.
import { useState } from 'react'
import { toast } from 'sonner'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDate } from '@/components/datetime/PhtDate'
import { EmptyState } from '@/components/ui/empty-state'
import { StatusChip } from '@/components/ui/status-chip'
import RowMenu, { type RowMenuItem } from '@/components/admin/list/RowMenu'
import { profileHref } from '@/app/dashboard/admin/deployment/accessibility/accessibility-columns'
import { applyOldSiteValue } from '@/app/dashboard/admin/address-flags/old-site-actions'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import {
  displayOldSiteValue, isWritableField, OLD_SITE_FIELD_LABELS, oldSiteSourceLabel, type OldSiteDiffRow, type OldSiteField,
} from '@/lib/accessibility/old-site-differences/types'

export const OLD_SITE_DIFF_HINT = "Each row is one detail that differs from the old site. A contact number the guard or the account link confirmed, or a civil status the guard confirmed in their own Accessibility report, after the old site's value was first seen is kept by the next import; the rest are replaced by the old site's, or use the old site's value here. An address is never changed by the import: update it on the old site and the row clears after the next import."

const muted = 'text-muted-foreground'

export default function OldSiteDifferencesList({ rows, field, canEdit, canViewEmployees }: { rows: OldSiteDiffRow[]; /** The Field filter in force (null = every field): an empty list then names it. */ field: OldSiteField | null; canEdit: boolean; canViewEmployees: boolean }) {
  const safeRefresh = useSafeRefresh()
  const [targetKey, setTargetKey] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const target = targetKey === null ? null : rows.find((r) => r.key === targetKey) ?? null

  async function confirm() {
    if (!target || !isWritableField(target.field)) return
    setPending(true)
    try {
      const r = await applyOldSiteValue({ employeeId: target.employeeId, field: target.field, seenAppValue: target.appValue, seenOldValue: target.oldSiteValue })
      // The server answered: a returned refusal revalidates nothing, so a refresh an earlier rejected attempt left owed runs here.
      const owed = noteServerReached()
      if ('error' in r) {
        toast.error(r.error)
        if (owed) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        setTargetKey(null)
        return
      }
      toast.success(`${OLD_SITE_FIELD_LABELS[target.field]} updated to the old site's value.`)
      setTargetKey(null)
    } catch (e) {
      if (isNextRedirect(e)) return // navigation in progress: no message
      addBreadcrumbLazy('action.rejected', 'accessibility:old-site-use-value')
      toast.error(actionFailureText(e, maybeDoneText('Update', 'updated')))
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    } finally { setPending(false) }
  }

  const menu = (r: OldSiteDiffRow) => {
    const items: RowMenuItem[] = []
    if (canEdit && isWritableField(r.field)) items.push({ key: 'use', label: "Use old site's value", onSelect: () => setTargetKey(r.key) })
    if (canViewEmployees) items.push({ key: 'profile', label: 'Open profile', href: profileHref(r.employeeId) })
    return <RowMenu who={`${r.guardName ?? r.guardCode ?? 'guard'}, ${OLD_SITE_FIELD_LABELS[r.field].toLowerCase()}`} items={items} />
  }
  const guardLine = (r: OldSiteDiffRow) => `${r.guardCode ?? '—'} · ${r.detachmentName ?? 'No detachment'}`
  const mono = (r: OldSiteDiffRow) => (r.field === 'contact' ? 'font-mono tabular-nums' : '')
  const nextImport = (r: OldSiteDiffRow) => (r.willKeep
    ? <StatusChip tone="info" className="max-w-full whitespace-normal break-words">{r.field === 'address' ? 'Keeps the app’s address' : 'Keeps the app’s value'}</StatusChip>
    : <StatusChip tone="warning" icon="attention" className="max-w-full whitespace-normal break-words">Replaced by the old site’s</StatusChip>)

  const columns: RTColumn<OldSiteDiffRow>[] = [
    {
      id: 'guard', label: 'Guard', card: 'name', thClassName: 'w-44',
      render: (r) => (
        <div className="min-w-0 break-words">
          <p className="font-medium text-foreground">{r.guardName ?? '—'}</p>
          <p className={`text-xs ${muted}`}>{guardLine(r)}</p>
        </div>
      ),
      cardRender: (r) => <span className="font-medium text-foreground">{r.guardName ?? '—'}</span>,
    },
    { id: 'guard_sub', label: 'Guard code and detachment', card: 'code', tableHidden: true, render: (r) => <span className="break-words text-xs">{guardLine(r)}</span> },
    { id: 'field', label: 'Field', card: 'fact', thClassName: 'w-[5.5rem]', render: (r) => <span className="font-medium text-foreground">{OLD_SITE_FIELD_LABELS[r.field]}</span> },
    {
      // In the table the "Next import" chip sits under the app's value it is about (one column fewer to fit ~790 px); the phone card keeps it as its own chip (the column below), so the card's Details leave it out here
      id: 'app', label: 'In the app', cardLabel: 'In the app', thClassName: 'w-48',
      render: (r) => (
        <div className="min-w-0 break-words text-sm">
          <p className={`text-foreground ${mono(r)}`}>{displayOldSiteValue(r.field, r.appValue)}</p>
          <p className={`text-xs ${muted}`}>
            {oldSiteSourceLabel(r.field, r.source)}{r.sourceAt && <> · <PhtDate instant={r.sourceAt} /></>}
          </p>
          <div className="mt-1">{nextImport(r)}</div>
        </div>
      ),
      cardRender: (r) => (
        <div className="min-w-0 break-words text-sm">
          <p className={`text-foreground ${mono(r)}`}>{displayOldSiteValue(r.field, r.appValue)}</p>
          <p className={`text-xs ${muted}`}>
            {oldSiteSourceLabel(r.field, r.source)}{r.sourceAt && <> · <PhtDate instant={r.sourceAt} /></>}
          </p>
        </div>
      ),
    },
    {
      id: 'old', label: 'Old site', cardLabel: 'Old site', thClassName: 'w-44',
      render: (r) => (
        <div className="min-w-0 break-words text-sm">
          <p className={`text-foreground ${mono(r)}`}>{displayOldSiteValue(r.field, r.oldSiteValue)}</p>
          <p className={`text-xs ${muted}`}>Exported <PhtDate ymd={r.exportDay} /></p>
        </div>
      ),
    },
    { id: 'next', label: 'Next import', card: 'chip', tableHidden: true, render: nextImport },
    { id: 'menu', label: <span className="sr-only">Actions</span>, cardLabel: 'Actions', card: 'menu', pinEnd: '7rem', align: 'right', thClassName: 'px-2', tdClassName: 'px-2', render: (r) => menu(r) },
  ]

  return (
    <>
      <p className={`mb-3 text-sm ${muted}`}>{OLD_SITE_DIFF_HINT}</p>
      <ResponsiveTable
        columns={columns}
        rows={rows}
        rowKey={(r) => r.key}
        cardVariant="list"
        rowPadClass="py-3"
        // The content area is ~790 px at a 1,186 px window, less the panel's padding: 11rem guard + 5.5rem field + 12rem app value, source and next-import chip + 11rem old site + 7rem pinned menu
        // = 46.5rem = 744 px (each width includes its cell padding). Every cell wraps, so nothing is clipped; below 744 px it scrolls with the menu pinned.
        tableMinWidth="744px"
        emptyState={<EmptyState kind="nothing-yet" message={field ? `No ${OLD_SITE_FIELD_LABELS[field].toLowerCase()} differs from the old site's latest export.` : "Nothing differs from the old site's latest export."} />}
      />
      <ConfirmActionDialog
        open={target !== null}
        onOpenChange={(o) => { if (!o && !pending) setTargetKey(null) }}
        title={target ? `Use the old site's ${OLD_SITE_FIELD_LABELS[target.field].toLowerCase()}?` : ''}
        description={target ? `${target.guardName ?? target.guardCode ?? 'This guard'}: replace ${displayOldSiteValue(target.field, target.appValue)} with ${displayOldSiteValue(target.field, target.oldSiteValue)}. The change is recorded in the employee's edit history.` : ''}
        confirmLabel="Use old site's value"
        pendingLabel="Saving..."
        pending={pending}
        onConfirm={() => { void confirm() }}
      />
    </>
  )
}
