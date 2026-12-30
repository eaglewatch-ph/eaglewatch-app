'use client'

// The "To check" list (#596): papers where HR's tracker sheet and the app disagree, each with up to two choices behind a
// ConfirmActionDialog (h34). The actions repaint the page; only an answer that saved nothing needs a re-read here.
import { useState } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { StatusChip } from '@/components/ui/status-chip'
import { acceptSheetDate, keepAppDate, type SheetCheckItem } from '@/lib/doc201/sheet-checks-actions'
import { SHEET_CHECK_LABELS, offersSheetDate } from '@/lib/doc201/sheet-checks'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { DEFAULT_TABLE_PER_PAGE, TABLE_PER_PAGE_OPTIONS } from '@/lib/ui/table-styles'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useRememberedPageSize } from '@/lib/ui/use-remembered-page-size'

type Choice = { item: SheetCheckItem; use: 'sheet' | 'app' }

const day = (ymd: string | null) => (ymd ? <PhtDate ymd={ymd} /> : 'no date')

export default function SheetChecksPanel({ items, canEdit }: { items: SheetCheckItem[]; canEdit: boolean }) {
  const safeRefresh = useSafeRefresh()
  const [choice, setChoice] = useState<Choice | null>(null)
  const [busy, setBusy] = useState(false)
  const [page, setPage] = useState(0)
  const [perPage, setPerPage] = useState(DEFAULT_TABLE_PER_PAGE)
  const [perPicked, setPerPicked] = useState(false)
  useRememberedPageSize('ef.toCheck.perPage', perPicked, perPage, (n) => { setPerPage(n); setPerPicked(true) }, { options: TABLE_PER_PAGE_OPTIONS })

  async function run() {
    if (!choice) return
    const { item, use } = choice
    setBusy(true)
    try {
      const res = use === 'sheet'
        ? await acceptSheetDate({ checkId: item.id, generation: item.generation!, sheetExpiry: item.sheetExpiry! })
        : await keepAppDate({ checkId: item.id, sheetExpiry: item.sheetExpiry, appExpiry: item.appExpiry })
      noteServerReached()
      // Nothing was saved and nothing repainted: the line may be out of date, so read it again.
      if ('error' in res) { toast.error(res.error); await safeRefresh(); return }
      toast.success(use === 'sheet' ? "Saved the sheet's date." : 'Kept. Waiting for HR to correct the sheet.')
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'doc201:sheet-check')
      toast.error(actionFailureText(e, maybeDoneText('Save', 'saved')))
      if (!isSignedOutRejection(e)) await safeRefresh() // busy stays set until the probe decides
    } finally { setBusy(false); setChoice(null) }
  }

  if (items.length === 0) {
    return <EmptyState kind="nothing-yet" message="Nothing to check. Papers where HR's tracker sheet and the app disagree are listed here after an upload." />
  }

  const chip = (r: SheetCheckItem) => r.waitingForHr
    ? <StatusChip tone="warning">Waiting for HR to correct the sheet</StatusChip>
    : <StatusChip tone="warning" icon="attention">Needs review</StatusChip>
  const appDate = (r: SheetCheckItem) => (
    <>
      {day(r.appExpiry)}
      {r.fromApprovedRenewal && <span className="block text-xs text-muted-foreground">From an approved renewal</span>}
    </>
  )
  const buttons = (r: SheetCheckItem) => {
    const sheet = offersSheetDate(r.reason) && r.generation !== null
    if (!sheet && r.waitingForHr) return null
    return (
      <div className="flex flex-wrap gap-2">
        {sheet && (
          <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={() => setChoice({ item: r, use: 'sheet' })}>
            Sheet is right
          </Button>
        )}
        {!r.waitingForHr && (
          <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={() => setChoice({ item: r, use: 'app' })}>
            App is right
          </Button>
        )}
      </div>
    )
  }

  const columns: RTColumn<SheetCheckItem>[] = [
    { id: 'guard', label: 'Guard', card: 'name', render: (r) => r.guardName },
    { id: 'code', label: 'Code', card: 'code', render: (r) => r.guardCode },
    { id: 'document', label: 'Document', render: (r) => r.docLabel },
    { id: 'sheet', label: 'Sheet date', render: (r) => day(r.sheetExpiry) },
    { id: 'app', label: 'App date', render: appDate },
    { id: 'reason', label: 'Why', render: (r) => SHEET_CHECK_LABELS[r.reason] },
    { id: 'status', label: 'Status', card: 'chip', render: chip },
    // The phone card's face: what is being decided, without opening Details.
    {
      id: 'summary', label: 'Summary', card: 'fact', tableHidden: true,
      render: (r) => <>{r.docLabel}: sheet {day(r.sheetExpiry)}, app {day(r.appExpiry)}</>,
    },
    ...(canEdit ? [{ id: 'choose', label: 'Choose', card: 'mainAction' as const, render: buttons }] : []),
  ]

  const waiting = items.filter((i) => i.waitingForHr).length
  // Settling the last line of the last page shortens the list: fall back to the page that is now the last.
  const pages = Math.max(1, Math.ceil(items.length / perPage))
  const current = Math.min(page, pages - 1)
  const pageRows = items.slice(current * perPage, (current + 1) * perPage)
  const use = choice?.use
  const picked = choice?.item

  return (
    <div className="space-y-3">
      <p className="text-sm">
        {items.length} paper{items.length === 1 ? '' : 's'} left to settle, {waiting} waiting for HR to correct the sheet.
        {canEdit ? '' : ' You have read-only access.'}
      </p>
      <ResponsiveTable columns={columns} rows={pageRows} rowKey={(r) => String(r.id)} cardVariant="list" />
      {items.length > TABLE_PER_PAGE_OPTIONS[0] && (
        <div className="overflow-hidden rounded-md border">
          {/* Prev / Next targets are "p<N>" tokens handed back to onNavigate: the page lives in this list, not in the URL. */}
          <PaginationFooter
            page={current + 1} perPage={perPage} total={items.length}
            prevHref={current > 0 ? `p${current}` : null} nextHref={current + 1 < pages ? `p${current + 2}` : null}
            perPageOptions={TABLE_PER_PAGE_OPTIONS} onPerPageChange={(n) => { setPerPage(n); setPerPicked(true); setPage(0) }}
            onPageSelect={(p) => setPage(p - 1)} onNavigate={(href) => setPage(Number(href.slice(1)) - 1)} alwaysShow
          />
        </div>
      )}
      <ConfirmActionDialog
        open={!!choice} onOpenChange={(o) => { if (!o) setChoice(null) }}
        title={use === 'sheet' ? "Use the sheet's date?" : 'Is the app right?'}
        description={picked && (
          use === 'sheet' ? (
            <>
              {picked.guardName}, {picked.docLabel}: the app&apos;s expiry changes from {day(picked.appExpiry)} to {day(picked.sheetExpiry)}.
              {picked.fromApprovedRenewal && <strong className="mt-2 block">The date in the app came from an approved renewal.</strong>}
            </>
          ) : (
            <>{picked.guardName}, {picked.docLabel}: nothing changes in the app. The line stays here until a later upload of the sheet agrees.</>
          )
        )}
        confirmLabel={use === 'sheet' ? 'Use sheet date' : 'Keep the app'} pendingLabel="Saving…" pending={busy}
        onConfirm={() => { void run() }}
      />
    </div>
  )
}
