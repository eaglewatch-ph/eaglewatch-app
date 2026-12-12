// app/dashboard/admin/human-resources/experience/backfill/BackfillWorklistClient.tsx
'use client'

import { useMemo, useState, useTransition } from 'react'
import Link from 'next/link'
import { Download } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh, type TransitionStarter } from '@/lib/ui/safe-refresh'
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
  { key: 'prior_stint', label: 'Prior stints' },
  { key: 'undated_exit', label: 'Undated exits' },
]

function fmtDate(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-PH', {
    year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC',
  })
}

function fmtYears(n: number): string {
  return `${n.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} yrs`
}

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

  return (
    <div className="space-y-4">
      {/* Kind switcher — two genuinely different jobs, not a filter over one list */}
      <div className="flex flex-wrap gap-2" role="group" aria-label="Backfill type">
        {KINDS.map(k => (
          <button
            key={k.key}
            type="button"
            aria-pressed={kind === k.key}
            onClick={() => selectKind(k.key)}
            className={cn(
              `rounded-lg border px-3 py-2 text-left text-sm ${
                kind === k.key
                  ? 'border-indigo-500 bg-indigo-50 text-indigo-800'
                  : 'border-gray-200 bg-white text-gray-600 hover:border-gray-300'
              }`,
              TAP_MD,
            )}
          >
            <span className="font-medium">{k.label}</span>
            <span className="ml-2 text-xs text-gray-500">{countsByKind[k.key].pending} pending</span>
          </button>
        ))}
      </div>

      <p className="max-w-3xl text-sm text-gray-500">
        {isExit ? (
          <>
            Guards who left with no recorded start date, so their tenure at exit is unknown and the
            Experience page&rsquo;s exit-timing median has to leave them out. Enter the start date from
            the 201 file — the exit date is the latest it can be.{' '}
            <span className="text-gray-400">
              These records carry no hire date, interview date or duty history anywhere in the system,
              so there is no date to suggest — the 201 file is the only source. Back-outs are not
              listed: a back-out never reported for duty, so there is no start date to record.
            </span>
          </>
        ) : (
          <>
            Reapplied guards whose earlier Eagle Watch stints have no dates yet — enter the start and end
            from the 201 file so those years count toward tenure. Skip a row when the file has no usable dates.
          </>
        )}
      </p>

      {/* Header stats */}
      <div className="grid grid-cols-3 gap-3 max-w-xl">
        <Stat value={String(counts.pending)} label={isExit ? 'Pending exits' : 'Pending stints'} />
        <Stat value={String(counts.skipped)} label="Skipped" />
        <Stat value={fmtYears(counts.recoveredYears)} label="Years recovered" tone="good" />
      </div>

      {/* Tabs + search + export */}
      <div className="flex flex-wrap items-center gap-2">
        {(['pending', 'dated', 'skipped'] as const).map(t => (
          <button
            key={t}
            type="button"
            aria-pressed={tab === t}
            onClick={() => selectTab(t)}
            className={cn(
              `rounded-full border px-3 py-1 text-sm capitalize ${
                tab === t ? 'border-indigo-500 bg-indigo-50 text-indigo-700 font-medium' : 'border-gray-200 bg-white text-gray-600 hover:border-gray-300'
              }`,
              TAP_MD,
            )}
          >
            {t} · {counts[t]}
          </button>
        ))}
        <input
          type="search"
          value={q}
          onChange={e => { setQ(e.target.value); setPage(1) }}
          placeholder="Search name / code / detachment"
          className={cn('ml-auto w-64 rounded-md border border-gray-200 px-3 py-1.5 text-base md:text-sm', TAP_MD)}
          aria-label="Search"
        />
        <Button asChild variant="outline" size="sm" className={TAP_MD}>
          {/* tap-ok: <Button asChild> merges TAP_MD onto this <a> via Radix Slot — verified in components/ui/button.tsx */}
          <a href={exportHref}><Download className="mr-1 h-4 w-4" aria-hidden />Export</a>
        </Button>
      </div>

      {canEdit && kind === 'prior_stint' && <ImportPanel />}

      {/* Table */}
      <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b bg-gray-50 text-left text-xs uppercase tracking-wide text-gray-500">
              <th className="px-3 py-2">Guard</th>
              {isExit ? (
                <>
                  <th className="px-3 py-2">Exit date</th>
                  <th className="px-3 py-2">Reason</th>
                </>
              ) : (
                <>
                  <th className="px-3 py-2">Prior code</th>
                  <th className="px-3 py-2">Current stint start</th>
                </>
              )}
              <th className="px-3 py-2">Detachment</th>
              <th className="px-3 py-2">
                {tab === 'dated'
                  ? 'Dated'
                  : tab === 'skipped'
                    ? 'Skip note'
                    : isExit ? 'Start date (from 201)' : 'Prior stint dates (from 201)'}
              </th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {pageRows.map(r => <Row key={r.episodeId} row={r} today={today} canEdit={canEdit} onDone={(startTransition) => safeRefresh({ startTransition })} />)}
            {pageRows.length === 0 && (
              <tr><td colSpan={6} className="px-3 py-8 text-center text-gray-500">
                {q.trim()
                  ? 'No rows match the search.'
                  : tab === 'pending'
                    ? isExit
                      ? 'Nothing pending — every exit has a start date or is skipped. 🎉'
                      : 'Nothing pending — every prior stint is dated or skipped. 🎉'
                    : 'No rows.'}
              </td></tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-end gap-2 text-sm">
          <Button variant="outline" size="sm" disabled={safePage <= 1} onClick={() => setPage(p => p - 1)} className={TAP_MD}>Prev</Button>
          <span className="text-gray-500">Page {safePage} / {totalPages}</span>
          <Button variant="outline" size="sm" disabled={safePage >= totalPages} onClick={() => setPage(p => p + 1)} className={TAP_MD}>Next</Button>
        </div>
      )}
    </div>
  )
}

function Stat({ value, label, tone }: { value: string; label: string; tone?: 'good' }) {
  return (
    <div className="rounded-lg border border-gray-200 bg-white p-3">
      <div className={`text-xl font-bold tabular-nums ${tone === 'good' ? 'text-emerald-600' : 'text-gray-900'}`}>{value}</div>
      <div className="text-xs text-gray-500">{label}</div>
    </div>
  )
}

function Row({ row, today, canEdit, onDone }: { row: BackfillRow; today: string; canEdit: boolean; onDone: (startTransition: TransitionStarter) => Promise<unknown> }) {
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [note, setNote] = useState('')
  const [skipMode, setSkipMode] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const isExit = row.kind === 'undated_exit'

  const run = (fn: () => Promise<{ ok: true } | { ok: false; error: string }>) => {
    setError(null)
    startTransition(async () => {
      // The actions don't revalidate, and some error returns follow a committed
      // write (e.g. undo cleared the date but the ledger delete failed), so
      // repaint after every settled attempt — still one render per click.
      let signedOut = false
      try {
        const res = await fn()
        // The server answered (ok or a returned error): drop a stale connection-lost toast. The repaint below covers any refresh it owed.
        noteServerReached()
        if ('error' in res && res.error) setError(res.error)
      } catch (err) {
        signedOut = isSignedOutRejection(err)
        addBreadcrumbLazy('action.rejected', 'experience-backfill:row')
        setError(actionFailureText(err, 'Something went wrong — the list below is refreshed; check the row before retrying.'))
      } finally {
        // The parent probes first, and the refresh runs inside this row's transition: the row stays locked until the refreshed rows land.
        if (!signedOut) await onDone(startTransition) // signed out: nothing was written, and a re-read would redirect to /login
      }
    })
  }

  const save = () => {
    if (isExit) {
      const valid = validateExitStartDate({ start, exitDate: row.exitDate, today })
      if (!valid.ok) { setError(valid.error); return }
      run(() => dateUndatedExitStart(row.episodeId, { start, note: note || undefined }))
      return
    }
    const valid = validateStintDates({ start, end, today, currentStintStart: row.currentStintStart })
    if (!valid.ok) { setError(valid.error); return }
    run(() => datePriorStint(row.episodeId, { start, end, note: note || undefined }))
  }

  // An exit start can be no later than the exit date; for the bulk-close
  // placeholder rows that is still a real bound (a stint can't start after its
  // closure was recorded), just not a real exit date.
  const startMax = isExit && row.exitDate && row.exitDate < today ? row.exitDate : today

  return (
    <tr className="border-b last:border-0 align-top">
      <td className="px-3 py-2">
        <Link href={`/dashboard/admin/human-resources/employees/${row.employeeId}`} className={cn('font-medium text-indigo-700 hover:underline inline-flex items-center', TAP_MD)}>
          {row.name}
        </Link>
        {row.currentCode && <div className="font-mono text-xs text-gray-500">{row.currentCode}</div>}
      </td>
      {isExit ? (
        <>
          <td className="px-3 py-2 whitespace-nowrap">
            {fmtDate(row.exitDate)}
            {row.exitDateIsPlaceholder && (
              <div className="text-xs text-amber-600" title="Bulk-close placeholder — the real exit date is unknown, so this exit stays out of the monthly charts even once the start is dated.">
                date unknown
              </div>
            )}
          </td>
          <td className="px-3 py-2 whitespace-nowrap">{row.exitReason ? exitReasonLabel(row.exitReason) : '—'}</td>
        </>
      ) : (
        <>
          <td className="px-3 py-2 font-mono text-xs">{row.priorCode ?? '—'}</td>
          <td className="px-3 py-2 whitespace-nowrap">{fmtDate(row.currentStintStart)}</td>
        </>
      )}
      <td className="px-3 py-2">{row.detachment ?? '—'}</td>
      <td className="px-3 py-2">
        {canEdit && row.tab === 'pending' && !skipMode && (
          <div className="flex flex-wrap items-center gap-2">
            <input type="date" value={start} max={startMax} onChange={e => setStart(e.target.value)}
              className={cn('rounded border border-gray-200 px-2 py-1 text-base md:text-xs', TAP_MD)}
              aria-label={isExit ? 'Stint start date' : 'Prior stint start date'} />
            {!isExit && (
              <>
                <span className="text-gray-400">→</span>
                <input type="date" value={end} max={today} onChange={e => setEnd(e.target.value)}
                  className={cn('rounded border border-gray-200 px-2 py-1 text-base md:text-xs', TAP_MD)} aria-label="Prior stint end date" />
              </>
            )}
            {isExit && <span className="text-xs text-gray-400">→ {fmtDate(row.exitDate)}</span>}
            <input
              value={note}
              onChange={e => setNote(e.target.value)}
              placeholder="Note (optional)"
              className={cn('w-40 rounded border border-gray-200 px-2 py-1 text-base md:text-xs', TAP_MD)}
              aria-label="Backfill note"
            />
          </div>
        )}
        {canEdit && row.tab === 'pending' && skipMode && (
          <input
            value={note}
            onChange={e => setNote(e.target.value)}
            placeholder="Why no dates? (e.g. 201 file missing)"
            className={cn('w-full rounded border border-gray-200 px-2 py-1 text-base md:text-xs', TAP_MD)}
            aria-label="Skip note"
          />
        )}
        {row.tab === 'dated' && (
          <span className="whitespace-nowrap">
            {fmtDate(row.start)} → {fmtDate(row.end)}
            {row.years != null && <span className="ml-2 font-medium text-emerald-700">+{fmtYears(row.years)}</span>}
          </span>
        )}
        {row.tab === 'skipped' && <span className="text-gray-600">{row.skipNote ?? '—'}</span>}
        {error && <div role="alert" className="mt-1 text-xs text-red-600">{error}</div>}
      </td>
      <td className="px-3 py-2 whitespace-nowrap text-right">
        {canEdit && row.tab === 'pending' && !skipMode && (
          <div className="flex justify-end gap-1">
            <Button size="sm" disabled={pending || !start || (!isExit && !end)} onClick={save} className={TAP_MD}>Save</Button>
            <Button size="sm" variant="ghost" disabled={pending} onClick={() => setSkipMode(true)} className={TAP_MD}>Skip…</Button>
          </div>
        )}
        {canEdit && row.tab === 'pending' && skipMode && (
          <div className="flex justify-end gap-1">
            <Button size="sm" variant="destructive" disabled={pending} onClick={() => run(() => skipPriorStint(row.episodeId, note || undefined))} className={TAP_MD}>Confirm skip</Button>
            <Button size="sm" variant="ghost" disabled={pending} onClick={() => { setSkipMode(false); setError(null) }} className={TAP_MD}>Cancel</Button>
          </div>
        )}
        {canEdit && row.tab === 'dated' && (
          <Button size="sm" variant="outline" disabled={pending} className={TAP_MD}
            onClick={() => run(() => isExit ? undoDateUndatedExitStart(row.episodeId) : undoDatePriorStint(row.episodeId))}>
            Undo
          </Button>
        )}
        {canEdit && row.tab === 'skipped' && (
          <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => unskipPriorStint(row.episodeId))} className={TAP_MD}>Unskip</Button>
        )}
      </td>
    </tr>
  )
}
