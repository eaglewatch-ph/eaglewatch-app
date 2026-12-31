'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import {
  loadWorklist, linkSlot, linkSlotsBulk, linkTempOut, revalidateManpowerPaths,
} from '../_shared/slot-linking-actions'
import { clearSlot } from '../_shared/slot-actions'
import type { WorklistRow } from '@/lib/slot-linking/load'
import type { Candidate } from '@/lib/slot-linking/match-pure'
import type { GuardOption } from '../_shared/guard-options-loader'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { NO_NAME_LABEL } from '@/lib/manpower/guard-name'

interface Props {
  initialCount: number
  autoExpand: boolean
  guardOptions: GuardOption[]
  /** Disables the Link / Clear / bulk controls inside the panel — never the
   *  Review/Hide toggle. Reviewing the worklist is a read (loadWorklist is
   *  role-gated only), so the page must not wrap this component in a
   *  disabled <fieldset>: that would disable the toggle too. */
  readOnly?: boolean
}

/**
 * Trailing debounce on the page repaint.
 *
 * Repainting means re-rendering this page from scratch — 223 McDonald's
 * branches, the chunked IDOF ledger, the ~1.7k-guard picker roster and ~1.1k
 * slot cells — which is seconds of server work. The old shape paid it TWICE per
 * click (once because `saveSlot` revalidated the current path, which makes Next
 * stream a fresh route tree back inside the action response, and once more from
 * a `router.refresh()`), with the whole panel disabled throughout.
 *
 * The panel keeps its own count and drops linked rows locally, so the repaint
 * only exists to update the grid BELOW it. Batch it to the end of a run of
 * clicks: one render per burst instead of two per click.
 */
const REFRESH_DEBOUNCE_MS = 1500

/**
 * Pairs per `linkSlotsBulk` call. Chunking the "Link all N" click keeps each
 * server round-trip well inside the function timeout and — the point — lets the
 * button report real progress instead of sitting dead for the whole batch.
 */
const BULK_CHUNK = 10

function Spinner({ light = false }: { light?: boolean }) {
  return (
    <span
      aria-hidden
      className={`inline-block h-3 w-3 shrink-0 rounded-full border-2 animate-spin ${
        light ? 'border-white/60 border-t-transparent' : 'border-gray-300 border-t-gray-500'
      }`}
    />
  )
}

function EvidenceChips({ c, isReliever }: { c: Candidate; isReliever: boolean }) {
  // Reliever rows (slot 5) corroborate across the whole store group, so their
  // scope chips say "in this group" rather than "here".
  const scopeWord = isReliever ? 'in this group' : 'here'
  return (
    <span className="inline-flex flex-wrap gap-1 items-center">
      {c.evidence.phoneMatch && (
        <span className="text-[10px] font-semibold bg-green-100 text-green-700 rounded-full px-1.5 py-0.5">
          📞 phone match{c.evidence.phoneUnique ? ' (only match)' : ''}
        </span>
      )}
      {c.evidence.phoneSuspect && (
        <span className="text-[10px] font-semibold bg-amber-100 text-amber-800 rounded-full px-1.5 py-0.5">
          ⚠ same phone typed on another slot
        </span>
      )}
      {c.evidence.nameScore > 0 && (
        <span className="text-[10px] font-semibold bg-blue-100 text-blue-700 rounded-full px-1.5 py-0.5">
          name {Math.round(c.evidence.nameScore * 100)}%
        </span>
      )}
      {c.evidence.linkedRelieverInGroup && (
        <span className="text-[10px] font-semibold bg-indigo-100 text-indigo-700 rounded-full px-1.5 py-0.5">
          already this group&apos;s reliever
        </span>
      )}
      {c.evidence.linkedSamePhone && (
        <span className="text-[10px] font-semibold bg-emerald-100 text-emerald-700 rounded-full px-1.5 py-0.5">
          same phone linked elsewhere
        </span>
      )}
      {c.evidence.assignedInScope && (
        <span className="text-[10px] font-semibold bg-purple-100 text-purple-700 rounded-full px-1.5 py-0.5">assigned {scopeWord}</span>
      )}
      {c.evidence.dutyDaysInScope > 0 && (
        <span className="text-[10px] font-semibold bg-cyan-100 text-cyan-700 rounded-full px-1.5 py-0.5">
          {c.evidence.dutyDaysInScope} duty day{c.evidence.dutyDaysInScope === 1 ? '' : 's'} {scopeWord}
        </span>
      )}
      {!c.linkable && (
        <span className="text-[10px] font-semibold bg-gray-200 text-gray-600 rounded-full px-1.5 py-0.5 uppercase">{c.status}</span>
      )}
    </span>
  )
}

function InlineGuardPicker({ guardOptions, onPick, disabled }: {
  guardOptions: GuardOption[]
  onPick: (g: GuardOption) => void
  disabled: boolean
}) {
  const [q, setQ] = useState('')
  const query = q.toLowerCase().trim()
  const filtered = query
    ? guardOptions.filter((g) =>
        g.full_name.toLowerCase().includes(query) ||
        g.guard_code?.toLowerCase().includes(query)).slice(0, 8)
    : []
  return (
    <div className="relative inline-block">
      <input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        disabled={disabled}
        placeholder="Search guards…"
        className={cn(TAP_MD, 'border border-gray-300 rounded-lg px-2 py-1 text-base md:text-xs w-44 focus:outline-none focus:ring-2 focus:ring-blue-400 disabled:bg-gray-50 disabled:text-gray-400')}
      />
      {filtered.length > 0 && (
        <div className="absolute z-20 left-0 top-full mt-1 w-64 bg-white rounded-lg shadow-xl border border-gray-200 max-h-48 overflow-y-auto">
          {filtered.map((g) => (
            <button key={g.id} type="button" disabled={disabled}
              onClick={() => { onPick(g); setQ('') }}
              className={cn(TAP_MD, 'w-full text-left px-2.5 py-1.5 hover:bg-blue-50 text-xs')}>
              <span className="font-semibold text-gray-900">{g.full_name}</span>
              {g.guard_code && <span className="text-gray-400 ml-1 font-mono">#{g.guard_code}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * Which control on a row is mid-flight. `emp:<id>` for a candidate's Link
 * button (so the spinner lands on the one that was actually clicked, not on
 * every Link in the row), `picker` for a free-search pick, `clear` for Clear
 * slot. Kept per row rather than as one panel-wide flag so linking one row
 * never freezes the other 62.
 */
type BusyKey = string | undefined

// Hoisted out of the panel body on purpose: defining a component inside the
// render function makes it a NEW component type on every render, so React
// unmounts and remounts the whole list — losing each InlineGuardPicker's typed
// query — every time any row's busy state changes.
function RowCard({ row, guardOptions, busy, locked, error, onLink, onClear }: {
  row: WorklistRow
  guardOptions: GuardOption[]
  busy: BusyKey
  locked: boolean
  error?: string
  onLink: (row: WorklistRow, employeeId: string, key: string) => void
  onClear: (row: WorklistRow) => void
}) {
  const disabled = locked || busy !== undefined
  return (
    <div className={`px-3 py-2.5 border-b border-amber-100 last:border-b-0 transition-opacity ${busy ? 'bg-blue-50/40' : ''}`}
      aria-busy={busy !== undefined}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[10px] font-bold uppercase tracking-wider bg-gray-100 text-gray-500 rounded px-1.5 py-0.5">{row.clientName}</span>
        <span className="text-sm font-semibold text-gray-900">{row.storeName}</span>
        <span className="text-xs text-gray-400">
          {row.kind === 'temp_out' ? 'Temporary Out' : row.slotNumber === 5 ? 'Reliever' : `Slot ${row.slotNumber}`}
        </span>
        <span className="text-xs text-gray-600">
          typed: <span className="font-semibold">{row.typedName || row.typedPhone || NO_NAME_LABEL}</span>
          {row.typedName && row.typedPhone && <span className="font-mono text-gray-400 ml-1">{row.typedPhone}</span>}
        </span>
      </div>
      <div className="mt-1.5 space-y-1">
        {row.candidates.map((c) => {
          const key = `emp:${c.employeeId}`
          const linking = busy === key
          return (
            <div key={c.employeeId} className="flex flex-wrap items-center gap-2">
              {c.linkable ? (
                <button type="button" disabled={disabled} onClick={() => onLink(row, c.employeeId, key)}
                  className={cn(TAP_MD, 'inline-flex items-center gap-1.5 text-xs bg-blue-600 text-white rounded-lg px-2.5 py-1 hover:bg-blue-700 disabled:opacity-50 font-medium min-w-[52px] justify-center')}>
                  {linking && <Spinner light />}
                  {linking ? 'Linking…' : 'Link'}
                </button>
              ) : (
                <span className="text-xs text-gray-400 px-2.5 py-1 border border-gray-200 rounded-lg cursor-not-allowed" title="Terminated record — linking blocked">
                  Blocked
                </span>
              )}
              <span className={`text-sm ${c.linkable ? 'text-gray-900' : 'text-gray-400 line-through'}`}>
                {c.fullName}
                {c.guardCode && <span className="text-gray-400 font-mono text-xs ml-1">#{c.guardCode}</span>}
              </span>
              <EvidenceChips c={c} isReliever={row.kind === 'slot' && row.slotNumber === 5} />
            </div>
          )
        })}
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <InlineGuardPicker guardOptions={guardOptions} disabled={disabled}
            onPick={(g) => onLink(row, g.id, 'picker')} />
          {busy === 'picker' && (
            <span className="inline-flex items-center gap-1.5 text-xs text-blue-700"><Spinner /> Linking…</span>
          )}
          {row.kind === 'slot' && (
            <button type="button" disabled={disabled} onClick={() => onClear(row)}
              className={cn(TAP_MD, 'inline-flex items-center gap-1.5 text-xs bg-red-50 text-red-600 rounded-lg px-2.5 py-1 hover:bg-red-100 disabled:opacity-50')}>
              {busy === 'clear' && <Spinner />}
              {busy === 'clear' ? 'Clearing…' : 'Clear slot'}
            </button>
          )}
          {error && <span className="text-xs text-red-600">{error}</span>}
        </div>
      </div>
    </div>
  )
}

function Group({ title, list, action, children }: {
  title: string
  list: WorklistRow[]
  action?: React.ReactNode
  children: React.ReactNode
}) {
  if (list.length === 0) return null
  return (
    <div>
      <div className="px-3 py-2 bg-amber-100/60 flex items-center justify-between gap-2">
        <span className="text-xs font-bold uppercase tracking-wider text-amber-900">{title} ({list.length})</span>
        {action}
      </div>
      {children}
    </div>
  )
}

function LoadingRows() {
  return (
    <div className="px-4 py-5 space-y-3" aria-hidden>
      {[0, 1, 2].map((i) => (
        <div key={i} className="animate-pulse space-y-1.5">
          <div className="h-3 w-1/3 rounded bg-gray-200" />
          <div className="h-3 w-2/3 rounded bg-gray-100" />
        </div>
      ))}
    </div>
  )
}

export default function UnlinkedSlotsSection({ initialCount, autoExpand, guardOptions, readOnly = false }: Props) {
  // Always starts CLOSED — including on the `?panel=unlinked` deep link, which
  // used to auto-open and immediately kick off the match computation on every
  // page load. The deep link still points here (highlighted + scrolled into
  // view below); opening is now the admin's click.
  const [expanded, setExpanded] = useState(false)
  const [rows, setRows] = useState<WorklistRow[] | null>(null)
  const [loading, setLoading] = useState(false)
  // A lost or refused READ (Retry offered). `text` replaces the alert's own sentence.
  const [loadError, setLoadError] = useState<{ text?: string } | null>(null)
  // "Link all" refused or rejected: kept apart, so a re-read neither wipes it nor offers to Retry it.
  const [bulkError, setBulkError] = useState<string | null>(null)
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  const [busyRows, setBusyRows] = useState<Record<string, string>>({})
  const [bulk, setBulk] = useState<{ done: number; total: number } | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [resolved, setResolved] = useState(0)
  // Purely an indicator — the background repaint disables nothing in here.
  const [syncing, setSyncing] = useState(false)
  // Clear-slot confirm: the row is snapshotted at click time and kept in its own state with a
  // separate `open` flag, so the typed name / store in the dialog text survive the close animation
  // (and the row, once removed from `rows`, can still be named).
  const [clearTarget, setClearTarget] = useState<WorklistRow | null>(null)
  const [clearOpen, setClearOpen] = useState(false)

  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const dirty = useRef(false)
  const bannerRef = useRef<HTMLDivElement | null>(null)
  // Rows linked or cleared while a read is out: its answer may predate the write and must not bring them back.
  const removedDuringLoad = useRef(new Set<string>())

  const flushRefresh = useCallback(() => {
    if (refreshTimer.current) {
      clearTimeout(refreshTimer.current)
      refreshTimer.current = null
    }
    if (!dirty.current) return
    dirty.current = false
    setSyncing(true)
    // revalidateManpowerPaths() revalidates the route we are standing on, so
    // Next re-renders it and streams the fresh tree back with the response —
    // that IS the repaint; no router.refresh() needed on top of it.
    revalidateManpowerPaths().catch(() => {}).finally(() => setSyncing(false))
  }, [])

  const scheduleRefresh = useCallback(() => {
    dirty.current = true
    if (refreshTimer.current) clearTimeout(refreshTimer.current)
    refreshTimer.current = setTimeout(flushRefresh, REFRESH_DEBOUNCE_MS)
  }, [flushRefresh])

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    removedDuringLoad.current.clear()
    try {
      const res = await loadWorklist()
      if ('error' in res) setLoadError({ text: res.error })
      else setRows(res.rows.filter((r) => !removedDuringLoad.current.has(r.rowId)))
    } catch (e) {
      // Only a signed-out / blocked-account rejection has something better to say than "check your connection".
      setLoadError({ text: actionFailureText(e, '') || undefined })
    } finally {
      setLoading(false)
    }
  }, [])

  // Deep link (?panel=unlinked, e.g. from the unlinked-manpower-names anomaly
  // card) no longer opens the panel — it scrolls it into view and rings it, so
  // the target is unmistakable without paying for the worklist on page load.
  // Placed above the initialCount===0 early return to keep hook order stable.
  useEffect(() => {
    if (!autoExpand) return
    bannerRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Never leave a debounced repaint unfired — the cached grid (and the two SA
  // manpower pages) would keep showing amber cells for slots already linked.
  useEffect(() => () => {
    if (refreshTimer.current) clearTimeout(refreshTimer.current)
    if (dirty.current) { dirty.current = false; revalidateManpowerPaths().catch(() => {}) }
  }, [])

  const setBusy = useCallback((rowId: string, key: string | null) => {
    setBusyRows((prev) => {
      if (key === null) {
        const { [rowId]: _drop, ...rest } = prev
        return rest
      }
      return { ...prev, [rowId]: key }
    })
  }, [])

  const removeRow = useCallback((rowId: string) => {
    removedDuringLoad.current.add(rowId)
    setRows((prev) => (prev ?? []).filter((r) => r.rowId !== rowId))
    setResolved((n) => n + 1)
    scheduleRefresh()
  }, [scheduleRefresh])

  const doLink = useCallback(async (row: WorklistRow, employeeId: string, key: string) => {
    setBusy(row.rowId, key)
    setRowErrors((e) => { const { [row.rowId]: _drop, ...rest } = e; return rest })
    try {
      const res = row.kind === 'slot'
        ? await linkSlot(row.detachmentId!, row.slotNumber!, employeeId, { name: row.rawGuardName, phone: row.typedPhone })
        : await linkTempOut(row.tempOutId!, employeeId, { name: row.rawGuardName, phone: row.typedPhone })
      if (res.error) {
        setRowErrors((e) => ({ ...e, [row.rowId]: (res as { message?: string }).message ?? res.error! }))
      } else removeRow(row.rowId)
    } catch (e) {
      if (isNextRedirect(e)) return // navigating away — no message
      addBreadcrumbLazy('action.rejected', 'unlinked-slots:link')
      setRowErrors((prev) => ({ ...prev, [row.rowId]: actionFailureText(e, 'Link failed — reload and try again.') }))
      // The link may have landed with only the response lost: show what is really left and let the grid below follow.
      if (!isSignedOutRejection(e)) { scheduleRefresh(); await load() }
    } finally {
      setBusy(row.rowId, null)
    }
  }, [removeRow, setBusy, scheduleRefresh, load])

  const requestClear = useCallback((row: WorklistRow) => {
    setClearTarget(row)
    setClearOpen(true)
  }, [])

  // `busyRows[rowId] === 'clear'` is set by THIS call from before the await until it settles, so it
  // doubles as the dialog's pending flag (and keeps the row's own buttons disabled, as before).
  const doClear = useCallback(async (row: WorklistRow) => {
    setBusy(row.rowId, 'clear')
    setRowErrors((e) => { const { [row.rowId]: _drop, ...rest } = e; return rest })
    let reread = false
    try {
      // The row's typed identity is the expectation: a slot changed (or linked) since the list loaded is not deleted.
      const outcome = await clearSlot(row.detachmentId!, row.slotNumber!, {
        revalidate: false,
        expect: { name: row.rawGuardName, phone: row.typedPhone, employeeId: null },
      })
      if (outcome === 'stale') {
        setRowErrors((prev) => ({ ...prev, [row.rowId]: 'This slot changed since it was loaded — refresh and try again.' }))
        return
      }
      removeRow(row.rowId)
      toast.success('Slot cleared')
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'unlinked-slots:clear')
      // Fixed text, never e.message. Said on the row only; it leaves with the row if the re-read shows the clear landed.
      setRowErrors((prev) => ({ ...prev, [row.rowId]: actionFailureText(e, 'Clear failed — reload and try again.') }))
      reread = !isSignedOutRejection(e)
    } finally {
      // Closed before the re-read, so it cannot shut a dialog opened for another row meanwhile.
      setClearOpen(false)
      if (reread) { scheduleRefresh(); await load() }
      setBusy(row.rowId, null)
    }
  }, [removeRow, setBusy, scheduleRefresh, load])

  const doBulk = useCallback(async (strong: WorklistRow[]) => {
    const pairs = strong
      .filter((r) => r.kind === 'slot' && r.candidates[0]?.linkable)
      .map((r) => ({
        rowId: r.rowId,
        detachmentId: r.detachmentId!,
        slotNumber: r.slotNumber!,
        employeeId: r.candidates[0].employeeId,
        expected: { name: r.rawGuardName, phone: r.typedPhone },
      }))
    if (pairs.length === 0) return
    setNotice(null)
    setBulkError(null)
    setBulk({ done: 0, total: pairs.length })
    let linked = 0
    let skipped = 0
    let rejected = false
    let rejection: unknown
    try {
      for (let i = 0; i < pairs.length; i += BULK_CHUNK) {
        const chunk = pairs.slice(i, i + BULK_CHUNK)
        const res = await linkSlotsBulk(chunk.map((c) => ({
          detachmentId: c.detachmentId, slotNumber: c.slotNumber, employeeId: c.employeeId, expected: c.expected,
        })))
        if ('error' in res) {
          setBulkError((res as { message?: string }).message ?? res.error)
          break
        }
        linked += res.linked
        skipped += res.skipped
        const done = new Set(chunk.map((c) => c.rowId))
        setRows((prev) => (prev ?? []).filter((r) => !done.has(r.rowId)))
        setResolved((n) => n + res.linked)
        setBulk({ done: Math.min(i + BULK_CHUNK, pairs.length), total: pairs.length })
      }
    } catch (e) {
      // Same wording and surface as the single Link / Clear paths. A chunk that REJECTED may still have
      // committed (only the response was lost), so the list is reloaded below to show what is really left.
      if (isNextRedirect(e)) return // navigating away — no message
      addBreadcrumbLazy('action.rejected', 'unlinked-slots:bulk-link')
      rejected = true
      rejection = e
    } finally {
      setBulk(null)
    }
    scheduleRefresh()
    if (rejected) {
      await load()
      setBulkError(actionFailureText(rejection, 'Bulk link failed — reload and try again.'))
      return
    }
    if (skipped > 0) {
      // Bulk skips raced or newly-terminal pairs. We optimistically dropped the
      // whole chunk from the list, so reload to put the skipped ones back —
      // the panel must never claim a slot is linked when it isn't.
      setNotice(`${linked} linked · ${skipped} skipped (already taken or terminated) — list reloaded.`)
      await load()
    } else if (linked > 0) {
      setNotice(`${linked} slot${linked === 1 ? '' : 's'} linked.`)
    }
  }, [load, scheduleRefresh])

  function expand() {
    setExpanded(true)
    if (!rows && !loading) load()
  }

  function collapse() {
    setExpanded(false)
    // Repaint the grid now rather than waiting out the debounce — the panel is
    // no longer covering it.
    flushRefresh()
  }

  if (initialCount === 0 && resolved === 0) return null

  const strong = (rows ?? []).filter((r) => r.tier === 'strong')
  const review = (rows ?? []).filter((r) => r.tier === 'suggested')
  const noMatch = (rows ?? []).filter((r) => r.tier === 'none')
  const bulkable = strong.filter((r) => r.kind === 'slot' && r.candidates[0]?.linkable)
  const remaining = rows?.length ?? initialCount
  const locked = bulk !== null

  const renderRows = (list: WorklistRow[]) => list.map((r) => (
    <RowCard key={r.rowId} row={r} guardOptions={guardOptions}
      busy={busyRows[r.rowId]} locked={locked} error={rowErrors[r.rowId]}
      onLink={doLink} onClear={requestClear} />
  ))

  return (
    <div ref={bannerRef}
      className={`rounded-xl border bg-amber-50 overflow-hidden ${
        autoExpand && !expanded
          ? 'border-amber-400 ring-2 ring-amber-300 ring-offset-2'
          : 'border-amber-300'
      }`}>
      <button type="button" onClick={() => (expanded ? collapse() : expand())}
        aria-expanded={expanded}
        className={cn(TAP_MD, 'w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-amber-100/60 transition-colors')}>
        <span className="text-sm font-semibold text-amber-900">
          ⚠ {remaining} typed guard name{remaining === 1 ? '' : 's'} not linked to an employee record
          {resolved > 0 && <span className="text-amber-700 font-normal ml-2">· {resolved} resolved this visit</span>}
        </span>
        <span className="flex items-center gap-2 shrink-0">
          {syncing && (
            <span className="hidden sm:inline-flex items-center gap-1.5 text-xs font-medium text-amber-700">
              <Spinner /> Updating page…
            </span>
          )}
          <span className="text-xs font-medium text-amber-800">{expanded ? 'Hide' : 'Review'}</span>
        </span>
      </button>
      {expanded && (
        <div className="bg-white border-t border-amber-200" aria-busy={loading || locked}>
          {/* Outside the write gate: reading again is not a write. */}
          {loadError && (
            <div className="px-4 py-3">
              <LoadFailedAlert what="the worklist" error={loadError.text} onRetry={() => void load()} />
            </div>
          )}
        <fieldset disabled={readOnly} className="contents">
          {/* Screen-reader + at-a-glance status for every async state in here. */}
          <p aria-live="polite" className="sr-only">
            {loading ? 'Computing matches' : bulk ? `Linking ${bulk.done} of ${bulk.total}` : notice ?? ''}
          </p>

          {bulk && (
            <div className="px-4 py-3 border-b border-blue-100 bg-blue-50">
              <div className="flex items-center gap-2 text-sm font-medium text-blue-900">
                <Spinner />
                Linking {bulk.done} of {bulk.total}…
              </div>
              <div className="mt-2 h-1.5 w-full rounded-full bg-blue-100 overflow-hidden">
                <div className="h-full rounded-full bg-blue-600 transition-all duration-300"
                  style={{ width: `${bulk.total ? Math.round((bulk.done / bulk.total) * 100) : 0}%` }} />
              </div>
            </div>
          )}

          {notice && !bulk && (
            <p className="px-4 py-2 text-sm text-green-700 bg-green-50 border-b border-green-100">{notice}</p>
          )}

          {loading && !rows && (
            <>
              <p className="px-4 pt-5 pb-1 text-sm text-gray-500 text-center inline-flex w-full items-center justify-center gap-2">
                <Spinner /> Computing matches…
              </p>
              <LoadingRows />
            </>
          )}
          {loading && rows && (
            <p className="px-4 py-2 text-xs text-gray-500 inline-flex items-center gap-2 border-b border-gray-100">
              <Spinner /> Refreshing the list…
            </p>
          )}
          {bulkError && <p role="alert" className="px-4 py-3 text-sm text-red-600">{bulkError}</p>}
          {rows && rows.length === 0 && !loading && (
            <p className="px-4 py-6 text-sm text-green-700 text-center">All typed names are linked. 🎉</p>
          )}
          {rows && rows.length > 0 && (
            <>
              <Group title="Strong matches" list={strong}
                action={bulkable.length > 0 ? (
                  <button type="button" disabled={locked} onClick={() => doBulk(strong)}
                    className={cn(TAP_MD, 'inline-flex items-center gap-1.5 text-xs bg-green-600 text-white rounded-lg px-3 py-1 hover:bg-green-700 disabled:opacity-50 font-medium')}>
                    {locked && <Spinner light />}
                    {locked ? 'Linking…' : `Link all ${bulkable.length} strong slot matches`}
                  </button>
                ) : undefined}>
                {renderRows(strong)}
              </Group>
              <Group title="Needs review" list={review}>{renderRows(review)}</Group>
              <Group title="No good match" list={noMatch}>{renderRows(noMatch)}</Group>
            </>
          )}
        </fieldset>
        </div>
      )}
      <ConfirmActionDialog
        open={clearOpen}
        onOpenChange={setClearOpen}
        title="Clear this slot?"
        description={clearTarget ? `"${clearTarget.typedName || clearTarget.typedPhone || NO_NAME_LABEL}" at ${clearTarget.storeName} becomes a visible vacancy.` : ''}
        confirmLabel="Clear slot"
        pendingLabel="Clearing…"
        pending={clearTarget !== null && busyRows[clearTarget.rowId] === 'clear'}
        onConfirm={() => { if (clearTarget) void doClear(clearTarget) }}
      />
    </div>
  )
}
