// app/dashboard/admin/deployment/accessibility/OverdueTabClient.tsx
//
// The Accessibility "Overdue" tab, By guard: four sections (Never filed, Overdue, No login yet, Login with no guard record), each a Panel holding a
// ResponsiveTable (phone cards + a table with the actions pinned right) and its own server pager. The metric strip and tabs belong to page.tsx.
// Bulk selection reuses the queue shell's own pieces. The only writes are the reminder actions.

'use client'

import { useCallback, useRef, useState, useTransition } from 'react'
import { useSearchParams } from 'next/navigation'
import { toast } from 'sonner'
import BulkResultDialog from '@/components/admin/queue-page/BulkResultDialog'
import BulkSelectToggle from '@/components/admin/queue-page/BulkSelectToggle'
import { BulkSelectionProvider } from '@/components/admin/queue-page/BulkSelectionContext'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import ResultSummary from '@/components/admin/queue-page/ResultSummary'
import { bulkSelectionIds, type BulkResult } from '@/components/admin/queue-page/bulk-selection'
import type { SectionPayload } from '@/components/admin/queue-page/types'
import ResponsiveTable from '@/components/cards/responsive-table'
import MobileSort from '@/components/tables/MobileSortSelect'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { TAP_MD } from '@/lib/ui/tap-target'
import { OVERDUE_PER_PAGE_OPTIONS } from '@/lib/accessibility/config'
import { useUrlParams } from '@/lib/use-url-params'
import { useRememberedPageSize } from '@/lib/ui/use-remembered-page-size'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import type { SortState } from '@/lib/queue-page/sort'
import type { OverdueRow } from '@/lib/accessibility/loader'
import { OVERDUE_SORT_OPTIONS, overdueColumnsFor } from './accessibility-columns'
import { nudgeOverdueUsers, nudgeOneOverdueUser, type NudgeResult } from './nudge-actions'
import { BulkBar } from '@/components/admin/list/bulk'
import { FilterRow } from '@/components/admin/list/FilterRow'
import SectionPanel from '@/components/admin/list/SectionPanel'

const EXPORT_PATH = '/dashboard/admin/deployment/accessibility/overdue-export'
const PAGE_PARAMS = ['never_page', 'overdue_page', 'noacct_page', 'unlinked_page'] as const
const PER_PAGE_KEY = 'queue-per-page:accessibility-overdue'

const guards = (n: number) => `${n} guard${n === 1 ? '' : 's'}`

export default function OverdueTabClient(props: {
  /** Pre-paged sections built server-side (page.tsx buildOverdueSections). */
  sections: SectionPayload<OverdueRow>[]
  /** Full overdue count across all pages (drives the Remind-all button). */
  totalOverdue: number
  /** Active column sort, parsed from `?sort=` by the server page. */
  sort: SortState
  /** `?q=` guard name / code search, parsed by the server page ('' = none). */
  q: string
  canEdit: boolean
  /** The viewer may open HR profiles: guard names link to them. */
  canViewEmployees: boolean
  /** `?detachment=` filter: a detachment id or 'none' (guards with no detachment). */
  activeDetachment: string | null
  activeDetachmentName: string | null
  /** The last-reminded / email-failed reads failed: those columns say so instead of "never". */
  reminderCheckFailed?: boolean
}) {
  const { sections, totalOverdue, sort, q, canEdit, canViewEmployees, activeDetachment, activeDetachmentName, reminderCheckFailed = false } = props
  // Sort, page size, search and detachment all write through useUrlParams: useSearchParams lags a pending navigation, so a control used inside that
  // window would drop the earlier change (sibling: guard-movement). Every write restarts the sections at page 1.
  const { writeParams, hrefWith } = useUrlParams()
  const visibleRows = sections.flatMap((s) => s.rows)

  const write = useCallback((edit: (sp: URLSearchParams) => void) => {
    writeParams((sp) => { edit(sp); for (const k of PAGE_PARAMS) sp.delete(k) }, { push: true })
  }, [writeParams])
  const onSort = useCallback((key: string) => {
    const dir = sort?.key !== key ? 'asc' : sort.dir === 'asc' ? 'desc' : null
    write((sp) => { if (dir) sp.set('sort', `${key}:${dir}`); else sp.delete('sort') })
  }, [sort, write])
  // The phone's Sort list picks a column and direction at once, through the same write and page reset as the headers.
  const onSortPick = useCallback((next: SortState) => {
    write((sp) => { if (next) sp.set('sort', `${next.key}:${next.dir}`); else sp.delete('sort') })
  }, [write])
  const onPerPage = useCallback((n: number) => write((sp) => sp.set('per_page', String(n))), [write])
  const onSearch = useCallback((value: string) => write((sp) => { const v = value.trim(); if (v) sp.set('q', v); else sp.delete('q') }), [write])
  const onDetachment = useCallback((id: string | null) => write((sp) => { if (id) sp.set('detachment', id); else sp.delete('detachment') }), [write])
  // The chips' X and Clear all clear their params in ONE write (two writes in a row would each start from the same stale query: #2592).
  const clearParams = useCallback((keys: readonly string[]) => write((sp) => { for (const k of keys) sp.delete(k) }), [write])
  const searchReset = useRef<(() => void) | null>(null)

  const urlHasSize = useSearchParams().has('per_page')
  useRememberedPageSize(PER_PAGE_KEY, urlHasSize, sections[0]?.perPage ?? 0, onPerPage, { options: OVERDUE_PER_PAGE_OPTIONS })

  const [bulkMode, setBulkMode] = useState(false)
  const [confirmAllOpen, setConfirmAllOpen] = useState(false)
  const [bulkConfirm, setBulkConfirm] = useState<{ accountIds: string[]; count: number; settle: (r: BulkResult) => void; started: { v: boolean } } | null>(null)
  const [nudgeResult, setNudgeResult] = useState<Extract<NudgeResult, { ok: true }> | null>(null)
  const [pending, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()

  const runRemindAll = useCallback(() => {
    startTransition(async () => {
      const r: NudgeResult = await nudgeOverdueUsers({ userIds: 'all' })
      if (!r.ok) { toast.error(r.error); return }
      if (r.skipped.length > 0) setNudgeResult(r)
      else toast.success(`Reminder sent to ${guards(r.applied)}.`)
      // The action already revalidated this page (nudge-actions.ts): no refresh of our own, just clear any connection warning an earlier failure left.
      noteServerReached()
    })
  }, [])

  const runRowRemind = useCallback((row: OverdueRow) => {
    startTransition(async () => {
      const r: NudgeResult = await nudgeOneOverdueUser(row.accountIds)
      if (!r.ok) { toast.error(r.error); return }
      toast.success(`Reminder sent to ${guards(r.applied)}.`)
      noteServerReached()
    })
  }, [])

  const bulkActions = canEdit ? [{
    label: 'Send reminder to selected', tone: 'primary' as const, customConfirm: true,
    onBulk: async (sel: Parameters<typeof bulkSelectionIds>[0]): Promise<BulkResult> => {
      const ids = bulkSelectionIds(sel)
      if (!ids || ids.length === 0) return { ok: false, error: 'Nothing selected.' }
      // Rows are keyed on the representative account: expand each selected guard to their full linked-account list.
      const byRowId = new Map(visibleRows.map((row) => [row.id, row]))
      const accountIds = ids.flatMap((id) => byRowId.get(id)?.accountIds ?? [id])
      // The page owns the confirm: the bar waits here until the staff member answers.
      return new Promise<BulkResult>((resolve) => {
        let done = false
        const settle = (r: BulkResult) => { if (!done) { done = true; resolve(r) } }
        setBulkConfirm({ accountIds, count: ids.length, settle, started: { v: false } })
      })
    },
  }] : []

  const confirmBulk = useCallback(async () => {
    const c = bulkConfirm
    if (!c) return
    c.started.v = true // the dialog closing after a confirm is not a cancel
    setBulkConfirm(null)
    // A rejected action (network drop, signed out) must still settle the bar's pending promise, or its busy state never clears.
    let r: NudgeResult
    try {
      r = await nudgeOverdueUsers({ userIds: c.accountIds })
    } catch (e) {
      // The send may have gone through with only the response lost: re-read once so "Last reminded" is not stale (not when signed out: a session-less refresh redirects to /login).
      addBreadcrumbLazy('action.rejected', 'accessibility-overdue:bulk-remind')
      if (!isSignedOutRejection(e)) void safeRefresh()
      c.settle({ ok: false, error: actionFailureText(e, maybeDoneText('Sending the reminder', 'sent')) })
      return
    }
    if (!r.ok) { c.settle({ ok: false, error: r.error }); return }
    noteServerReached() // the action revalidated the page
    c.settle({ ok: true, applied: r.applied, skipped: r.skipped })
  }, [bulkConfirm, safeRefresh])

  const clearAllKeys = ['q', 'detachment'] as const
  const activeFilters = [
    ...(q ? [{ key: 'q', label: `“${q}”`, clearHref: hrefWith((sp) => { sp.delete('q') }), onClear: () => clearParams(['q']) }] : []),
    ...(activeDetachment ? [{
      key: 'detachment',
      label: activeDetachment === 'none' ? 'No detachment' : `Detachment: ${activeDetachmentName ?? 'selected'}`,
      clearHref: hrefWith((sp) => { sp.delete('detachment') }),
      onClear: () => clearParams(['detachment']),
    }] : []),
  ]
  const columns = overdueColumnsFor({ canViewEmployees, canEdit, bulk: bulkMode && canEdit, busy: pending, onRemind: runRowRemind, sort, onSort })

  return (
    <BulkSelectionProvider bulkMode={bulkMode && canEdit}>
      <div className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <FilterRow
            searchValue={q}
            searchPlaceholder="Search guard name or code…"
            onSearchCommit={onSearch}
            searchResetRef={searchReset}
            detachmentId={activeDetachment && activeDetachment !== 'none' ? activeDetachment : null}
            onDetachmentCommit={onDetachment}
          />
          <div className="flex flex-wrap items-center gap-2">
            {canEdit && (
              <>
                <BulkSelectToggle bulkMode={bulkMode} onBulkModeChange={setBulkMode} variant="outline" />
                <Button className={TAP_MD} disabled={pending || totalOverdue === 0} onClick={() => setConfirmAllOpen(true)}>
                  Remind all overdue guards ({totalOverdue})
                </Button>
              </>
            )}
            <ExportCsvButton exportPath={EXPORT_PATH} />
          </div>
        </div>
        <div className="[&_select]:min-h-[44px]"><MobileSort options={OVERDUE_SORT_OPTIONS} state={sort} setSort={onSortPick} /></div>
        {reminderCheckFailed && (
          <Alert><AlertDescription>Couldn&apos;t check: last reminder. The Last reminded column and the email-failed marker may be incomplete.</AlertDescription></Alert>
        )}
        {activeFilters.length > 0 && (
          <ResultSummary
            sectionTotals={sections.map((s) => s.totalRows)}
            activeFilters={activeFilters}
            clearAllHref={hrefWith((sp) => { for (const k of clearAllKeys) sp.delete(k) })}
            onClearAll={() => clearParams(clearAllKeys)}
            onBeforeClear={(key) => { if (key === 'q' || key === 'all') searchReset.current?.() }}
            noun="guard"
          />
        )}
        {sections.map((s) => (
          <SectionPanel
            key={s.taxonomy.id}
            title={s.taxonomy.label}
            count={s.totalRows}
            definition={s.taxonomy.definition}
            tickRows={canEdit && s.taxonomy.selectable ? s.rows.map((r) => ({ id: r.id, kind: r.status })) : undefined}
          >
            <ResponsiveTable
              columns={columns}
              rows={s.rows}
              rowKey={(r) => r.id}
              cardVariant="list"
              rowPadClass="py-3"
              tableMinWidth="860px"
              emptyState={activeFilters.length > 0
                ? <EmptyState kind="no-match" message="No guards match these filters." onClearFilters={() => clearParams(clearAllKeys)} />
                : <EmptyState kind="nothing-yet" message={s.taxonomy.emptyBody ?? 'Nobody in this section.'} />}
            />
            {/* The footer renders nothing for an empty section: no bordered wrapper then, or it shows as an empty strip. */}
            {s.totalRows > 0 && (
              <div className="mt-3 overflow-hidden rounded-lg border">
                <PaginationFooter
                  page={s.page} perPage={s.perPage} total={s.totalRows} prevHref={s.prevHref} nextHref={s.nextHref}
                  perPageOptions={OVERDUE_PER_PAGE_OPTIONS} onPerPageChange={onPerPage} alwaysShow
                />
              </div>
            )}
          </SectionPanel>
        ))}
      </div>
      <BulkBar actions={bulkActions} />
      <ConfirmActionDialog
        open={confirmAllOpen}
        onOpenChange={setConfirmAllOpen}
        title="Remind all overdue guards?"
        description={`Sends an in-app reminder and email to all ${totalOverdue} overdue guards and one grouped heads-up per detachment supervisor. Guards reminded within the last 24 hours will be skipped.`}
        confirmLabel="Remind all"
        pending={pending}
        onConfirm={() => { setConfirmAllOpen(false); runRemindAll() }}
      />
      <ConfirmActionDialog
        open={bulkConfirm !== null}
        onOpenChange={(open) => { if (open) return; if (bulkConfirm && !bulkConfirm.started.v) bulkConfirm.settle({ ok: true, applied: 0, cancelled: true }); setBulkConfirm(null) }}
        title={`Send a reminder to ${bulkConfirm ? guards(bulkConfirm.count) : 'the selected guards'}?`}
        description="Sends an in-app reminder and email to each selected guard. Guards reminded within the last 24 hours will be skipped."
        confirmLabel="Send reminder"
        onConfirm={() => void confirmBulk()}
      />
      <BulkResultDialog
        open={nudgeResult !== null}
        result={nudgeResult ?? { ok: true, applied: 0, skipped: [] }}
        noun="guard"
        onClose={() => setNudgeResult(null)}
      />
    </BulkSelectionProvider>
  )
}
