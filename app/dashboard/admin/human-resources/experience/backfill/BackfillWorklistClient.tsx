// app/dashboard/admin/human-resources/experience/backfill/BackfillWorklistClient.tsx
'use client'

import { useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from 'react'
import Link from 'next/link'
import { Download, OctagonAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Panel } from '@/components/ui/panel'
import { StatusChip } from '@/components/ui/status-chip'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import RowMenu, { type RowMenuItem } from '@/components/admin/list/RowMenu'
import { PhtDate } from '@/components/datetime/PhtDate'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import {
  datePriorStint, undoDatePriorStint, skipPriorStint, unskipPriorStint,
  dateUndatedExitStart, undoDateUndatedExitStart,
} from './actions'
import { ImportPanel } from './ImportPanel'
import { validateStintDates, validateExitStartDate } from '@/lib/experience/backfill'
import { exitReasonLabel } from '@/lib/experience/constants'
import type { BackfillKind, BackfillRow, KindCounts } from './data'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const PER_PAGE = 25
type Tab = 'pending' | 'dated' | 'skipped'

const KINDS: { key: BackfillKind; label: string }[] = [
  { key: 'prior_stint', label: 'Earlier jobs with Eagle Watch' },
  { key: 'undated_exit', label: 'Exits with no start date' },
]

const TABS: { key: Tab; label: string }[] = [
  { key: 'pending', label: 'Pending' },
  { key: 'dated', label: 'Dated' },
  { key: 'skipped', label: 'Skipped' },
]

const PLACEHOLDER_NOTE = 'Bulk-close placeholder: the real exit date is unknown, so this exit stays out of the monthly charts even once the start is dated.'

const profileHref = (id: string) => `/dashboard/admin/human-resources/employees/${id}`

function fmtYears(n: number): string {
  return `${n.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} years`
}

/** A filter / tab control: navy when chosen, outline otherwise (the same look as the other EWDS worklists). */
function ToggleButton({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <Button type="button" size="sm" variant={on ? 'default' : 'outline'} aria-pressed={on} onClick={onClick} className={TAP_MD}>
      {children}
    </Button>
  )
}

/** Which box is open, and for which row: the date form, the skip question, or the undo question. Nothing is written until it is confirmed. */
type RowDialog = { type: 'dates' | 'skip' | 'undo'; row: BackfillRow }

export function BackfillWorklistClient({
  today, rows, priorStint, undatedExit, initialKind, canEdit,
}: {
  today: string
  rows: BackfillRow[]
  priorStint: KindCounts
  undatedExit: KindCounts
  initialKind: BackfillKind
  /** Human Resources edit right: false hides the import panel and every date / skip / undo control. */
  canEdit: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const [kind, setKind] = useState<BackfillKind>(initialKind)
  const [tab, setTab] = useState<Tab>('pending')
  const [q, setQ] = useState('')
  const [page, setPage] = useState(1)
  const [dialog, setDialog] = useState<RowDialog | null>(null)
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)
  // Set when a write in the open box succeeded: the box closes once the transition (write plus refresh) has settled, i.e. the refreshed rows landed.
  const [closeWhenSettled, setCloseWhenSettled] = useState(false)
  const [pending, startTransition] = useTransition()
  // The button that opened the date box: Radix returns focus only to a registered trigger, and this box has none.
  const openerRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (closeWhenSettled && !pending) { setCloseWhenSettled(false); setDialog(null) }
  }, [closeWhenSettled, pending])

  const countsByKind: Record<BackfillKind, KindCounts> = { prior_stint: priorStint, undated_exit: undatedExit }
  const counts = countsByKind[kind]
  const isExit = kind === 'undated_exit'

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return rows.filter(r => {
      if (r.kind !== kind) return false
      if (r.tab !== tab) return false
      if (!needle) return true
      return (
        r.name.toLowerCase().includes(needle)
        || (r.currentCode ?? '').toLowerCase().includes(needle)
        || (r.priorCode ?? '').toLowerCase().includes(needle)
        || (r.detachment ?? '').toLowerCase().includes(needle)
      )
    })
  }, [rows, kind, tab, q])

  const totalPages = Math.max(1, Math.ceil(filtered.length / PER_PAGE))
  const safePage = Math.min(page, totalPages)
  const pageRows = filtered.slice((safePage - 1) * PER_PAGE, safePage * PER_PAGE)

  const selectTab = (t: Tab) => { setTab(t); setPage(1) }
  const selectKind = (k: BackfillKind) => { setKind(k); setTab('pending'); setPage(1) }
  const exportHref = `/dashboard/admin/human-resources/experience/backfill/export?kind=${kind}&tab=${tab}${q.trim() ? `&q=${encodeURIComponent(q.trim())}` : ''}`

  // ---- one write at a time, one repaint per click ----

  /** Runs one write. The actions don't revalidate, and some error returns follow a committed write (e.g. undo cleared the date but the ledger
   *  delete failed), so the list repaints after every settled attempt. On success the open box closes once the refreshed rows have landed (see the effect above). */
  const run = (fn: () => Promise<{ ok: true } | { ok: false; error: string }>) => {
    setError(null)
    startTransition(async () => {
      let signedOut = false
      let succeeded = false
      try {
        const res = await fn()
        // The server answered (ok or a returned error): drop a stale connection-lost toast. The repaint below covers any refresh it owed.
        noteServerReached()
        if ('error' in res && res.error) setError(res.error)
        else succeeded = true
      } catch (err) {
        signedOut = isSignedOutRejection(err)
        addBreadcrumbLazy('action.rejected', 'experience-backfill:row')
        setError(actionFailureText(err, 'Something went wrong — the list below is refreshed; check the row before retrying.'))
      } finally {
        // The refresh runs inside this transition: the controls stay locked until the refreshed rows land.
        if (!signedOut) await safeRefresh({ startTransition }) // signed out: nothing was written, and a re-read would redirect to /login
        if (succeeded) setCloseWhenSettled(true)
      }
    })
  }

  const openDialog = (type: RowDialog['type'], row: BackfillRow) => {
    setStart(''); setEnd(''); setNote(''); setError(null)
    setDialog({ type, row })
  }
  const closeDialog = () => { setDialog(null); setError(null) }

  const saveDates = (row: BackfillRow) => {
    const exit = row.kind === 'undated_exit'
    if (exit) {
      const valid = validateExitStartDate({ start, exitDate: row.exitDate, today })
      if (!valid.ok) { setError(valid.error); return }
      run(() => dateUndatedExitStart(row.episodeId, { start, note: note || undefined }))
      return
    }
    const valid = validateStintDates({ start, end, today, currentStintStart: row.currentStintStart })
    if (!valid.ok) { setError(valid.error); return }
    run(() => datePriorStint(row.episodeId, { start, end, note: note || undefined }))
  }

  // ---- table pieces ----

  const nameLink = (r: BackfillRow) => (
    <Link href={profileHref(r.employeeId)} className={cn(TAP_MD, 'inline-flex min-w-0 items-center break-words font-medium text-link hover:underline md:inline')}>
      {r.name}
    </Link>
  )

  const placeholderChip = (r: BackfillRow) => r.exitDateIsPlaceholder && (
    <span title={PLACEHOLDER_NOTE}>
      <StatusChip tone="warning">Date unknown</StatusChip>
    </span>
  )

  const dash = <span className="text-muted-foreground">—</span>
  const ymd = (v: string | null) => (v ? <PhtDate ymd={v} className="tabular-nums" /> : dash)

  function mainAction(r: BackfillRow): ReactNode {
    if (r.tab === 'pending') {
      return (
        <Button type="button" variant="outline" disabled={pending} onClick={() => openDialog('dates', r)}
          aria-label={`Enter dates for ${r.name}`} className={TAP_MD}>
          Enter dates
        </Button>
      )
    }
    if (r.tab === 'skipped') {
      return (
        <Button type="button" variant="outline" disabled={pending} onClick={() => run(() => unskipPriorStint(r.episodeId))}
          aria-label={`Unskip ${r.name}`} className={TAP_MD}>
          Unskip
        </Button>
      )
    }
    return null
  }

  function rowMenu(r: BackfillRow): ReactNode {
    const items: RowMenuItem[] = []
    if (r.tab === 'pending') items.push({ key: 'skip', label: 'Skip', onSelect: () => openDialog('skip', r) })
    if (r.tab === 'dated') items.push({ key: 'undo', label: 'Undo dates', onSelect: () => openDialog('undo', r) })
    return <RowMenu who={r.name} items={items} disabled={pending} />
  }

  const columns: RTColumn<BackfillRow>[] = [
    {
      id: 'name',
      label: 'Guard',
      card: 'name',
      thClassName: 'min-w-44',
      render: r => (
        <div>
          {nameLink(r)}
          {r.currentCode && <div className="font-mono text-xs text-muted-foreground">{r.currentCode}</div>}
        </div>
      ),
      cardRender: r => nameLink(r),
    },
    { id: 'code', label: 'Code', card: 'code', tableHidden: true, render: r => r.currentCode },
    ...(isExit ? [
      {
        id: 'exitDate',
        label: 'Exit date',
        card: 'fact',
        render: r => (
          <span className="inline-flex flex-wrap items-center gap-2">
            {ymd(r.exitDate)}
            {placeholderChip(r)}
          </span>
        ),
        cardRender: r => (
          <span className="inline-flex flex-wrap items-center gap-2">
            {r.exitDate
              ? <span>{r.exitDateIsPlaceholder ? 'Closed' : 'Left'} <PhtDate ymd={r.exitDate} /></span>
              : dash}
            {placeholderChip(r)}
          </span>
        ),
      } satisfies RTColumn<BackfillRow>,
      { id: 'reason', label: 'Reason', render: r => (r.exitReason ? exitReasonLabel(r.exitReason) : dash) } satisfies RTColumn<BackfillRow>,
    ] : [
      { id: 'priorCode', label: 'Earlier code', render: r => (r.priorCode ? <span className="font-mono text-xs">{r.priorCode}</span> : dash) } satisfies RTColumn<BackfillRow>,
      {
        id: 'currentStart',
        label: 'Current start',
        card: 'fact',
        render: r => ymd(r.currentStintStart),
        cardRender: r => (r.currentStintStart ? <>Current job since <PhtDate ymd={r.currentStintStart} /></> : null),
      } satisfies RTColumn<BackfillRow>,
    ]),
    { id: 'detachment', label: 'Detachment', render: r => <span className="break-words">{r.detachment ?? '—'}</span> },
    ...(tab === 'dated' ? [
      {
        id: 'dated',
        label: 'Dated',
        thClassName: 'min-w-48',
        render: r => (
          <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="whitespace-nowrap">{ymd(r.start)} → {ymd(r.end)}</span>
            {r.years != null && <StatusChip tone="success">+{fmtYears(r.years)}</StatusChip>}
          </span>
        ),
        cardRender: r => <span className="whitespace-nowrap">{ymd(r.start)} → {ymd(r.end)}</span>,
      } satisfies RTColumn<BackfillRow>,
      // The years chip on the phone card's front (the table shows it beside the dates).
      { id: 'years', label: 'Years recovered', card: 'chip', tableHidden: true, render: r => (r.years != null ? <StatusChip tone="success">+{fmtYears(r.years)}</StatusChip> : null) } satisfies RTColumn<BackfillRow>,
    ] : []),
    ...(tab === 'skipped' ? [
      { id: 'skipNote', label: 'Skip note', thClassName: 'min-w-48', render: r => <span className="break-words">{r.skipNote ?? '—'}</span> } satisfies RTColumn<BackfillRow>,
    ] : []),
    ...(canEdit ? [
      {
        id: 'actions',
        label: 'Action',
        align: 'right',
        card: 'mainAction',
        // Sized to what each tab's row holds: Enter dates + menu, menu only, Unskip.
        pinEnd: tab === 'pending' ? '14rem' : '9rem',
        thClassName: 'px-2',
        tdClassName: 'px-2',
        render: r => (
          <div className="flex items-center justify-end gap-2">
            {mainAction(r)}
            {rowMenu(r)}
          </div>
        ),
        cardRender: r => mainAction(r),
      } satisfies RTColumn<BackfillRow>,
      { id: 'menu', label: 'Action menu', card: 'menu', tableHidden: true, render: r => rowMenu(r) } satisfies RTColumn<BackfillRow>,
    ] : []),
  ]

  const searching = q.trim() !== ''
  const emptyState = searching ? (
    <EmptyState kind="no-match" message="No rows match the search." onClearFilters={() => { setQ(''); setPage(1) }} />
  ) : (
    <EmptyState
      kind="nothing-yet"
      message={tab === 'pending'
        ? isExit
          ? 'Nothing waiting. Every exit has a start date or has been skipped.'
          : 'Nothing waiting. Every earlier job has dates or has been skipped.'
        : tab === 'dated' ? 'No dates entered yet.' : 'Nothing skipped.'}
    />
  )

  // ---- boxes ----

  const dlg = dialog?.row ?? null
  const dlgIsExit = dlg?.kind === 'undated_exit'
  // An exit with no exit date can't be dated here (validateExitStartDate refuses it), so its box offers no form, only Close.
  const dlgCannotDate = dlgIsExit && !dlg?.exitDate
  // An exit start can be no later than the exit date; for the bulk-close
  // placeholder rows that is still a real bound (a stint can't start after its
  // closure was recorded), just not a real exit date.
  const startMax = dlg && dlgIsExit && dlg.exitDate && dlg.exitDate < today ? dlg.exitDate : today
  const errorLine = error && <p role="alert" className="break-words text-sm text-danger-fg">{error}</p>

  return (
    <div className="space-y-4">
      {/* Two genuinely different jobs, not a filter over one list */}
      <div className="flex flex-wrap gap-2" role="group" aria-label="Kind of missing dates">
        {KINDS.map(k => (
          <ToggleButton key={k.key} on={kind === k.key} onClick={() => selectKind(k.key)}>
            {k.label} · {countsByKind[k.key].pending} pending
          </ToggleButton>
        ))}
      </div>

      <div className="max-w-3xl space-y-1 text-sm text-muted-foreground">
        {isExit ? (
          <>
            <p>
              Guards who left with no recorded start date, so we do not know how long they stayed. The Experience page&rsquo;s
              exit-timing median has to leave them out. Enter the start date from the 201 file; the exit date is the latest it can be.
            </p>
            <p>
              No hire date, interview date or duty history exists anywhere else in the system, so the 201 file is the only source.
              Back-outs are not listed: a back-out never reported for duty, so there is no start date to record.
            </p>
          </>
        ) : (
          <p>
            Guards who came back to Eagle Watch and have earlier jobs with no dates yet. Enter the start and end from the 201 file so
            those years count toward tenure. Skip a row when the file has no usable dates.
          </p>
        )}
      </div>

      <Panel>
        <dl className="grid grid-cols-3 gap-3">
          <div>
            <dd className="text-xl font-bold tabular-nums">{counts.pending}</dd>
            <dt className="text-xs text-muted-foreground">{isExit ? 'Exits waiting for a start date' : 'Earlier jobs waiting for dates'}</dt>
          </div>
          <div>
            <dd className="text-xl font-bold tabular-nums">{counts.skipped}</dd>
            <dt className="text-xs text-muted-foreground">Skipped</dt>
          </div>
          <div>
            <dd className="text-xl font-bold tabular-nums text-success-fg">{fmtYears(counts.recoveredYears)}</dd>
            <dt className="text-xs text-muted-foreground">Years recovered</dt>
          </div>
        </dl>
      </Panel>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2" role="group" aria-label="Status">
          {TABS.map(t => (
            <ToggleButton key={t.key} on={tab === t.key} onClick={() => selectTab(t.key)}>
              {t.label} {counts[t.key]}
            </ToggleButton>
          ))}
        </div>
        {/* Phones: the search row takes its own full line (search fills it, Export beside it); from sm it sits right of the tabs. */}
        <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto sm:flex-1 sm:justify-end">
          <Input
            type="search"
            value={q}
            onChange={e => { setQ(e.target.value); setPage(1) }}
            placeholder="Search name, code or detachment"
            className={cn('min-w-0 flex-1 sm:max-w-64', TAP_MD)}
            aria-label="Search"
          />
          <Button asChild variant="outline" className={TAP_MD}>
            {/* tap-ok: <Button asChild> merges TAP_MD onto this <a> via Radix Slot — verified in components/ui/button.tsx */}
            <a href={exportHref}><Download aria-hidden="true" />Export</a>
          </Button>
        </div>
      </div>

      {canEdit && kind === 'prior_stint' && <ImportPanel />}

      {/* A write from the list itself (Unskip) has no box of its own to show its error in. */}
      {error && !dialog && (
        <Alert variant="destructive">
          <OctagonAlert aria-hidden="true" />
          <AlertDescription className="break-words text-danger-fg">{error}</AlertDescription>
        </Alert>
      )}

      <ResponsiveTable
        columns={columns}
        rows={pageRows}
        page={safePage}
        rowKey={r => r.episodeId}
        cardVariant="list"
        rowPadClass="py-3"
        tableMinWidth="900px"
        emptyState={emptyState}
      />

      {totalPages > 1 && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-sm text-muted-foreground">
          <span>{filtered.length} total</span>
          <span className="flex items-center gap-2">
            <Button type="button" size="sm" variant="outline" disabled={safePage <= 1} onClick={() => setPage(p => p - 1)} className={TAP_MD}>Prev</Button>
            <span>Page {safePage} / {totalPages}</span>
            <Button type="button" size="sm" variant="outline" disabled={safePage >= totalPages} onClick={() => setPage(p => p + 1)} className={TAP_MD}>Next</Button>
          </span>
        </div>
      )}

      {/* Enter dates: the row's form. Stays open and locked while the write and the refresh run; closes when the refreshed rows land. */}
      <Dialog open={dialog?.type === 'dates'} onOpenChange={o => { if (!o && !pending) closeDialog() }}>
        <DialogContent
          className="max-h-[90dvh] overflow-y-auto"
          onOpenAutoFocus={() => { openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null }}
          onCloseAutoFocus={e => {
            // Put focus back on the opener unless it left the page (a refresh moved the row away).
            const opener = openerRef.current
            if (opener?.isConnected) { e.preventDefault(); opener.focus() }
          }}
        >
          {dlg && dialog?.type === 'dates' && (
            <form
              className="grid gap-4"
              onSubmit={e => { e.preventDefault(); if (!pending && !dlgCannotDate) saveDates(dlg) }}
            >
              <DialogHeader>
                {/* pr-8: keeps a long name clear of the dialog's close button (absolute, top right). */}
                <DialogTitle className="pr-8">Enter dates for {dlg.name}</DialogTitle>
                <DialogDescription>
                  {dlgIsExit ? (
                    dlg.exitDateIsPlaceholder && dlg.exitDate ? (
                      <>Enter when they started, from the 201 file. Their real exit date is unknown: <PhtDate ymd={dlg.exitDate} /> is only when the record was closed, so the start can be no later than that.</>
                    ) : dlg.exitDate ? (
                      <>Enter when they started, from the 201 file. They left on <PhtDate ymd={dlg.exitDate} />, so the start can be no later than that.</>
                    ) : (
                      <>There is no exit date on record for this row, so it can't be dated here. Date it from the guard's profile timeline instead.</>
                    )
                  ) : (
                    <>Enter when this earlier job started and ended, from the 201 file. It must end before the current job starts.</>
                  )}
                </DialogDescription>
              </DialogHeader>
              {dlgCannotDate ? errorLine : (
                <div className="space-y-3">
                  <div className="space-y-1">
                    <label htmlFor="backfill-start" className="text-sm font-medium">Start date</label>
                    <Input id="backfill-start" type="date" value={start} max={startMax} disabled={pending} onChange={e => setStart(e.target.value)} className={TAP_MD} />
                  </div>
                  {!dlgIsExit && (
                    <div className="space-y-1">
                      <label htmlFor="backfill-end" className="text-sm font-medium">End date</label>
                      <Input id="backfill-end" type="date" value={end} max={today} disabled={pending} onChange={e => setEnd(e.target.value)} className={TAP_MD} />
                    </div>
                  )}
                  <div className="space-y-1">
                    <label htmlFor="backfill-note" className="text-sm font-medium">Note (optional)</label>
                    <Input id="backfill-note" value={note} disabled={pending} onChange={e => setNote(e.target.value)} className={TAP_MD} />
                  </div>
                  {errorLine}
                </div>
              )}
              <DialogFooter>
                <Button type="button" variant="outline" disabled={pending} onClick={closeDialog} className={TAP_MD}>{dlgCannotDate ? 'Close' : 'Cancel'}</Button>
                {!dlgCannotDate && <Button type="submit" disabled={pending || !start || (!dlgIsExit && !end)} className={TAP_MD}>Save</Button>}
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Skip asks for the reason first (navy: it can be undone with Unskip). */}
      <ConfirmActionDialog
        open={dialog?.type === 'skip'}
        onOpenChange={o => { if (!o) closeDialog() }}
        title={`Skip ${dlg?.name ?? 'this row'}?`}
        description="Use this when the 201 file has no usable dates. The row moves to Skipped, and you can unskip it later."
        confirmLabel="Skip"
        pending={pending}
        onConfirm={() => { if (dlg) run(() => skipPriorStint(dlg.episodeId, note || undefined)) }}
      >
        <div className="space-y-2">
          <Input
            value={note}
            disabled={pending}
            onChange={e => setNote(e.target.value)}
            placeholder="Why no dates? (e.g. 201 file missing)"
            className={TAP_MD}
            aria-label="Skip note"
          />
          {errorLine}
        </div>
      </ConfirmActionDialog>

      {/* Undo erases dates HR typed (for an exit it blanks the stint start): always asks, in the red box. */}
      <ConfirmActionDialog
        open={dialog?.type === 'undo'}
        onOpenChange={o => { if (!o) closeDialog() }}
        title={`Undo the dates for ${dlg?.name ?? 'this row'}?`}
        description="The dates you entered are removed and the row goes back to Pending."
        confirmLabel="Undo dates"
        confirmVariant="destructive"
        pending={pending}
        onConfirm={() => {
          if (!dlg) return
          const id = dlg.episodeId
          run(() => (dlg.kind === 'undated_exit' ? undoDateUndatedExitStart(id) : undoDatePriorStint(id)))
        }}
      >
        {errorLine}
      </ConfirmActionDialog>
    </div>
  )
}
