'use client'
import { Fragment, useMemo, useState, useTransition, type ReactNode } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { commitAwolBackfill, type BackfillCommitRow } from './actions'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { rbtdStatusShortLabel } from '@/lib/movements/links'
import { TriangleAlert } from 'lucide-react'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { ListCard, type ListCardProps } from '@/components/ui/list-card'
import { StatusChip } from '@/components/ui/status-chip'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { cn } from '@/lib/utils'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const PAGE_SIZE = 50

export type BackfillRow = {
  employeeId: string
  name: string
  guardCode: string
  status: string                    // raw key: awol_unverified | awol_confirmed | awol_notice_sent
  detachment: string | null         // name, null when unlinked
  detachmentStatus: string | null
  latestAwolMovementDate: string | null
  dtrLastPresent: string | null     // prefill for the date input
  dtrReadFailed: boolean            // the attendance read for this guard failed: a blank date is "unknown", not "none"
  addressBlank: boolean
  pendingRbtd: { id: string; reviewStatus: string } | null
  priorClosedCases: number
  alreadyHasCase: boolean           // shown for completeness, excluded from commit
}

// Owner-facing group order: the notice_sent + confirmed bypasses first.
const GROUP_ORDER = ['awol_confirmed', 'awol_notice_sent', 'awol_unverified'] as const

const statusLabel = (s: string) => MOVEMENT_LABEL[s] ?? s.replace(/_/g, ' ')

const DATES_CHECK = 'last duty dates from attendance'

export default function BackfillClient({ rows, today, canEdit, sideChecksFailed }: {
  rows: BackfillRow[]
  today: string
  /** Deployment edit right: false hides selection, the date inputs and Create (commitAwolBackfill refuses viewers). */
  canEdit: boolean
  /** Side checks that could not be read (the page names them); the list still shows. */
  sideChecksFailed: string[]
}) {
  const safeRefresh = useSafeRefresh()
  const [pending, start] = useTransition()
  const [showConfirm, setShowConfirm] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  // Editable last-duty dates, keyed by employeeId. Seeded lazily from the DTR
  // prefill; '' means "no date" (case will be born no_attendance).
  const [dates, setDates] = useState<Record<string, string>>({})

  const flatRows = useMemo(() => {
    const flat: BackfillRow[] = []
    for (const g of GROUP_ORDER) flat.push(...rows.filter((r) => r.status === g))
    // Anything with an unexpected status (shouldn't happen — server filters) goes last.
    flat.push(...rows.filter((r) => !(GROUP_ORDER as readonly string[]).includes(r.status)))
    return flat
  }, [rows])

  const groupCounts = useMemo(() => {
    const m = new Map<string, number>()
    for (const r of flatRows) m.set(r.status, (m.get(r.status) ?? 0) + 1)
    return m
  }, [flatRows])

  const totalPages = Math.max(1, Math.ceil(flatRows.length / PAGE_SIZE))
  const [page, setPage] = useState(1)
  const currentPage = Math.min(page, totalPages)
  const pageRows = flatRows.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE)

  const datesFailed = sideChecksFailed.includes(DATES_CHECK)
  const otherChecksFailed = sideChecksFailed.filter((c) => c !== DATES_CHECK)
  const dateFor = (r: BackfillRow) => dates[r.employeeId] ?? r.dtrLastPresent ?? ''
  const selectable = flatRows.filter((r) => !r.alreadyHasCase)
  const allSelected = selectable.length > 0 && selectable.every((r) => selected.has(r.employeeId))

  const toggleRow = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const toggleAll = () =>
    setSelected(allSelected ? new Set() : new Set(selectable.map((r) => r.employeeId)))

  const selectedRows = selectable.filter((r) => selected.has(r.employeeId))
  const noDateCount = selectedRows.filter((r) => !dateFor(r)).length
  const rbtdCount = selectedRows.filter((r) => r.pendingRbtd).length

  const submit = () => {
    const payload: BackfillCommitRow[] = selectedRows.map((r) => {
      const d = dateFor(r)
      return {
        employeeId: r.employeeId,
        lastDutyDate: d || null,
        lastDutySource: !d ? 'none' : d === r.dtrLastPresent ? 'dtr' : 'manual',
      }
    })
    // commitAwolBackfill no longer revalidatePath: this handler is the one repaint. A returned
    // { ok:false } (gate, rate limit, empty/over-cap) precedes every insert, so it does not repaint;
    // per-row failures come back inside { ok:true, data.failed } (success repaints); a rejection
    // can follow created cases, so it repaints too. The selection is kept on a rejection: rows
    // that did get a case turn into "already has a case" and fall out of the committable set.
    start(async () => {
      try {
        const res = await commitAwolBackfill(payload)
        // A returned result proves the server was reached; the ok path repaints below, a returned error writes nothing so only an owed refresh runs.
        const owed = noteServerReached()
        if (!res.ok) { toast.error(res.error); if (owed) await safeRefresh(); return }
        const { created, skipped, failed } = res.data
        const parts = [`${created} case${created === 1 ? '' : 's'} created`]
        if (skipped.length) parts.push(`${skipped.length} skipped`)
        if (failed.length) parts.push(`${failed.length} failed`)
        const detail = [
          ...skipped.slice(0, 3).map((s) => `${s.key}: ${s.reason}`),
          ...failed.slice(0, 3).map((f) => `${f.key}: ${f.error}`),
        ].join(' · ')
        ;(failed.length ? toast.warning : toast.success)(`Backfill: ${parts.join(', ')}.`, detail ? { description: detail } : undefined)
        setSelected(new Set())
        setShowConfirm(false)
        await safeRefresh()
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'awol-backfill:commit')
        toast.error(actionFailureText(e, 'Backfill failed — check your connection and try again. Some cases may already be created.'))
        setShowConfirm(false)
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  // A side check that could not be read: the list still shows, its flags (or date boxes) may be blank.
  const sideAlert = sideChecksFailed.length > 0 && (
    <Alert className="flex flex-wrap items-center gap-3 border-warning-border bg-warning-surface text-warning-fg-strong">
      <TriangleAlert aria-hidden="true" />
      <AlertDescription className="min-w-0 flex-1 break-words text-warning-fg-strong">
        {otherChecksFailed.length > 0 && <>Couldn&apos;t check: {otherChecksFailed.join(', ')}. Those flags may be missing. </>}
        {datesFailed && <>Some last duty dates could not be pre-filled; type them in or Retry.</>}
      </AlertDescription>
      <Button type="button" variant="outline" className={TAP_MD} onClick={() => void safeRefresh()}>
        Retry
      </Button>
    </Alert>
  )

  // Nothing left to create (no rows, or every row already has a case): the all-clear shows above whatever cards remain.
  const allClear = selectable.length === 0 && (
    <div className="rounded-lg border bg-card">
      <EmptyState kind="nothing-yet" message="Every guard marked AWOL has a case. The nightly sweep also adopts new ones automatically." />
    </div>
  )

  if (flatRows.length === 0) {
    return (
      <div className="space-y-4">
        {sideAlert}
        {allClear}
      </div>
    )
  }

  // The card shows two flags at most (ListCard's tuple type); the rest go to Details.
  const cardChips = (flags: ReactNode[]): ListCardProps['chips'] =>
    flags.length >= 2 ? [flags[0], flags[1]] : flags.length === 1 ? [flags[0]] : []

  // Every flag this row has, most important first. The card shows two; the rest go to Details.
  const flagsFor = (r: BackfillRow): ReactNode[] => {
    const flags: ReactNode[] = []
    if (r.alreadyHasCase) flags.push(<StatusChip key="case" tone="neutral">Already has a case</StatusChip>)
    if (r.pendingRbtd) {
      flags.push(
        <Link
          key="rbtd"
          href={`/dashboard/admin/deployment/guard-movement/${r.pendingRbtd.id}`}
          title="Will auto-close when the back-to-duty request is approved."
          className={cn(TAP_MD, 'inline-flex items-center')}
        >
          <StatusChip tone="warning" icon="attention">{rbtdStatusShortLabel(r.pendingRbtd.reviewStatus).replace(/^RBTD/, 'Back-to-duty request')}</StatusChip>
        </Link>,
      )
    }
    if (!r.detachment) flags.push(<span key="det" title="Will need attention."><StatusChip tone="warning" icon="attention">No detachment</StatusChip></span>)
    if (r.addressBlank) {
      flags.push(<span key="addr" title="Letters are blocked until an address exists."><StatusChip tone="warning" icon="attention">No mailing address</StatusChip></span>)
    }
    if (r.priorClosedCases > 0) {
      flags.push(
        <span key="prior" title="Legit second episode — closed history stays untouched.">
          <StatusChip tone="info">{r.priorClosedCases} earlier case{r.priorClosedCases === 1 ? '' : 's'}</StatusChip>
        </span>,
      )
    }
    return flags
  }

  return (
    <div className="space-y-4">
      {sideAlert}
      {allClear}

      {/* Toolbar */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        {canEdit && <div className="flex items-center gap-3 flex-wrap">
          <label className={cn(TAP_MD, 'flex items-center gap-1.5 text-sm text-muted-foreground cursor-pointer')}>
            {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
            <input type="checkbox" checked={allSelected} onChange={toggleAll} className="rounded border-input" />
            Select all that can get a case ({selectable.length})
          </label>
          {selectedRows.length > 0 && (
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-medium">{selectedRows.length} selected</span>
              <Button type="button" className={TAP_MD} onClick={() => setShowConfirm(true)}>
                Create {selectedRows.length} case{selectedRows.length === 1 ? '' : 's'}…
              </Button>
              <Button type="button" variant="outline" className={TAP_MD} onClick={() => setSelected(new Set())}>
                Clear
              </Button>
            </div>
          )}
        </div>}
        <span className="text-xs text-muted-foreground">Creates unconfirmed cases only — no status changes, no letters.</span>
      </div>

      {/* Grouped rows */}
      <div className="space-y-2">
        {pageRows.map((r, i) => {
          const showHeader = i === 0 || r.status !== pageRows[i - 1].status
          const d = dateFor(r)
          const flags = flagsFor(r)
          const extraFlags = flags.slice(2)
          return (
            <Fragment key={r.employeeId}>
              {showHeader && (
                <h2 className="mb-2 mt-4 text-sm font-semibold text-muted-foreground first:mt-0">
                  {statusLabel(r.status)} <span className="font-normal">({groupCounts.get(r.status) ?? 0})</span>
                </h2>
              )}
              <div className="flex items-start gap-2">
                {canEdit && (
                  <label className={cn('flex shrink-0 cursor-pointer items-center justify-center', TAP_ICON_MD)}>
                    {/* tap-ok: native checkbox — the wrapping <label> above is the 44x44 box and forwards the tap */}
                    <input
                      type="checkbox"
                      checked={selected.has(r.employeeId)}
                      onChange={() => toggleRow(r.employeeId)}
                      disabled={r.alreadyHasCase}
                      aria-label={`Select ${r.name} for backfill`}
                      className="rounded border-input disabled:opacity-40"
                    />
                  </label>
                )}
                <ListCard
                  className={cn('min-w-0 flex-1', r.alreadyHasCase && 'bg-muted opacity-70')}
                  name={r.name}
                  code={r.guardCode ? `#${r.guardCode}` : undefined}
                  chips={cardChips(flags)}
                  fact={`${r.detachment ?? '—'} · Last on DTR ${r.dtrReadFailed ? 'could not be read' : (r.dtrLastPresent ?? '—')}`}
                  mainAction={canEdit && !r.alreadyHasCase ? (
                    <div className="space-y-1">
                      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                        Last duty date
                        <Input
                          type="date"
                          value={d}
                          max={today}
                          onChange={(e) => setDates((prev) => ({ ...prev, [r.employeeId]: e.target.value }))}
                          className={TAP_MD}
                        />
                      </label>
                      {!d && <p className="text-xs text-warning-fg" title="Without a date the case is born no_attendance and cannot be confirmed until one is set.">Needs a date later</p>}
                    </div>
                  ) : undefined}
                  details={[
                    { id: 'detachment-status', label: 'Detachment status', value: r.detachment ? (r.detachmentStatus ?? '—') : null },
                    { id: 'latest-movement', label: 'Latest AWOL movement date', value: r.latestAwolMovementDate },
                    { id: 'last-dtr', label: 'Last DTR present date', value: r.dtrReadFailed ? 'Could not be read' : r.dtrLastPresent },
                    ...(extraFlags.length > 0
                      ? [{ id: 'more-flags', label: 'Also', value: <span className="flex flex-wrap items-center gap-2">{extraFlags}</span> }]
                      : []),
                  ]}
                />
              </div>
            </Fragment>
          )
        })}
      </div>

      {/* Pager (selection + commit span ALL pages) */}
      {flatRows.length > PAGE_SIZE && (
        <div className="overflow-hidden rounded-lg border">
          <PaginationFooter
            page={currentPage}
            perPage={PAGE_SIZE}
            total={flatRows.length}
            prevHref={currentPage > 1 ? `p${currentPage - 1}` : null}
            nextHref={currentPage < totalPages ? `p${currentPage + 1}` : null}
            perPageOptions={[PAGE_SIZE]}
            onPerPageChange={() => {}}
            onPageSelect={setPage}
            onNavigate={(href) => setPage(Number(href.slice(1)))}
          />
        </div>
      )}

      {/* Commit confirm */}
      <ConfirmActionDialog
        open={showConfirm}
        onOpenChange={(v) => { if (!pending) setShowConfirm(v) }}
        title={`Create ${selectedRows.length} unconfirmed case${selectedRows.length === 1 ? '' : 's'}?`}
        description={
          <>
            Each guard gets an unconfirmed AWOL case on the Review tab — no status changes,
            no movements, no letters. Every guard is re-verified server-side before insert.
            {noDateCount > 0 && (
              <> <span className="font-medium text-warning-fg">{noDateCount}</span> selected row{noDateCount === 1 ? ' has' : 's have'} no
              last duty date — those cases will be born “no attendance” and can’t be confirmed until a date is set.</>
            )}
            {rbtdCount > 0 && (
              <> <span className="font-medium text-warning-fg">{rbtdCount}</span> ha{rbtdCount === 1 ? 's' : 've'} a pending back-to-duty request —
              their cases will auto-close when it is approved.</>
            )}
            {datesFailed && <> The last duty dates could not be pre-filled, so check each date before you create.</>}
          </>
        }
        confirmLabel={`Create ${selectedRows.length} case${selectedRows.length === 1 ? '' : 's'}`}
        pendingLabel="Creating…"
        pending={pending}
        onConfirm={submit}
      />
    </div>
  )
}
