// app/dashboard/admin/deployment/expiring-files/targets/DetachmentTargetsClient.tsx
'use client'

// The interactive half of the per-detachment targets page: the two bulk paths
// (seed from current backlog / paste a CSV), the CSV export, and the per-row
// editor.
//
// A client module because the CSV columns are built here — a `ColumnDef.field`
// can be a function and so cannot cross the server→client boundary as a prop
// (#930). The export is the other half of the round-trip: what it writes is
// what `parseTargetCsv` reads back, matched by HEADER NAME so a spreadsheet
// that reordered columns still imports.
//
// DEEP LINK. The Overview's "vs target" cells link here as `#det-<detachmentId>`
// (every table row carries that id). On load and on `hashchange` the page finds
// that row — clearing a search that hides it and jumping to its page — scrolls it
// to the middle, rings it for about two seconds and, for someone who can edit,
// opens its editor with the target input focused. A viewer gets the scroll and
// ring only; an id that names no listed detachment does nothing.

import { useActionState, useEffect, useMemo, useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import { DOC201_BACKLOG_TARGET_MAX } from '@/lib/doc201/backlog-target'
import { DOC201_SEED_CUT_PRESETS } from '@/lib/doc201/detachment-targets'
import {
  clearAllDetachmentTargets, clearDetachmentTarget, importDetachmentTargetsCsv,
  saveDetachmentTarget, seedDetachmentTargets, type TargetsResult,
} from './actions'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export interface TargetRowData {
  detachmentId: string
  detachmentName: string
  backlog: number
  guards: number
  target: number | null
  targetMonth: string | null
}

const PAGE_SIZE = 25
/** How long the deep-linked row stays ringed. */
const HIGHLIGHT_MS = 2000

/** `#det-<id>` → the detachment id, or null for any other (or malformed) hash. */
function detachmentIdFromHash(hash: string): string | null {
  const m = /^#det-(.+)$/.exec(hash)
  if (!m) return null
  try {
    return decodeURIComponent(m[1])
  } catch {
    return null
  }
}

/** "Dec 2026" from "2026-12" — noon-UTC anchored, UTC-pinned (lint:tz idiom).*/
function monthLabel(month: string): string {
  return new Date(`${month}-01T12:00:00Z`).toLocaleDateString('en-PH', {
    month: 'short', year: 'numeric', timeZone: 'UTC',
  })
}

/** Signed distance, rendered the way the Target row renders it. */
function DistanceCell({ row }: { row: TargetRowData }) {
  if (row.target == null) return <span className="text-gray-300">—</span>
  const gap = row.backlog - row.target
  if (gap <= 0) {
    return (
      <span className="font-medium text-emerald-700">
        met{gap < 0 ? ` · ${Math.abs(gap).toLocaleString('en-PH')} under` : ''}
      </span>
    )
  }
  return <span className="font-medium text-amber-700">+{gap.toLocaleString('en-PH')} to clear</span>
}

/** Toast on an action result. An EFFECT, not a memo: a toast is a side effect,
 *  and firing it during render double-fires under StrictMode and again on any
 *  unrelated re-render that happens to recompute the memo. */
function useResultToast(state: TargetsResult) {
  useEffect(() => {
    if (state?.error) toast.error(state.error)
    else if (state?.ok) toast.success(state.message ?? 'Saved.')
  }, [state])
}

export default function DetachmentTargetsClient({
  rows,
  canEdit,
  defaultMonth,
}: {
  rows: TargetRowData[]
  canEdit: boolean
  defaultMonth: string
  today: string
}) {
  const [q, setQ] = useState('')
  const [page, setPage] = useState(0)
  const [sort, setSort] = useState<'backlog' | 'distance' | 'name'>('backlog')
  const [seedState, seedAction, seeding] = useActionState(seedDetachmentTargets, {} as TargetsResult)
  const [csvState, csvAction, importing] = useActionState(importDetachmentTargetsCsv, {} as TargetsResult)
  const [rowState, rowAction, savingRow] = useActionState(saveDetachmentTarget, {} as TargetsResult)
  const [busy, startBusy] = useTransition()
  const [editing, setEditing] = useState<string | null>(null)
  // Deep link: `reveal` is the id still to be brought on screen (search cleared, page jumped, scrolled);
  // `highlightId` is the row ringed for HIGHLIGHT_MS; `focusId` asks for that row's target input to be focused once its editor is mounted.
  const [reveal, setReveal] = useState<string | null>(null)
  const [highlightId, setHighlightId] = useState<string | null>(null)
  const [focusId, setFocusId] = useState<string | null>(null)
  // Read by the hash listener, which must NOT re-fire when a save refreshes `rows` (the hash is still in the URL).
  const rowsRef = useRef(rows)
  useEffect(() => { rowsRef.current = rows }, [rows])

  useResultToast(seedState)
  useResultToast(csvState)
  useResultToast(rowState)

  // Close the row editor when the SAVE SUCCEEDS, never on submit.
  // `onSubmit={() => setEditing(null)}` unmounts the <form> synchronously,
  // while React is still dispatching its action — the request is aborted and
  // the row silently reverts to its old value. A failed save also has to keep
  // the editor open, or the owner loses what they typed along with the toast
  // telling them why.
  useEffect(() => {
    if (rowState?.ok) setEditing(null)
  }, [rowState])

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    const base = needle
      ? rows.filter((r) => r.detachmentName.toLowerCase().includes(needle))
      : rows
    const sorted = [...base]
    if (sort === 'name') sorted.sort((a, b) => a.detachmentName.localeCompare(b.detachmentName))
    else if (sort === 'distance') {
      // Sites with no target sink to the bottom: "furthest from target" is not
      // a question they have an answer to, and floating them to the top would
      // bury the sites that DO.
      sorted.sort((a, b) => {
        const da = a.target == null ? -Infinity : a.backlog - a.target
        const db = b.target == null ? -Infinity : b.backlog - b.target
        return db - da || a.detachmentName.localeCompare(b.detachmentName)
      })
    } else sorted.sort((a, b) => b.backlog - a.backlog || a.detachmentName.localeCompare(b.detachmentName))
    return sorted
  }, [rows, q, sort])

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const safePage = Math.min(page, pages - 1)
  const pageRows = filtered.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE)

  // Step 1: on load and on every hash change, pick up a `#det-<id>` that names a listed detachment.
  useEffect(() => {
    const read = () => {
      const id = detachmentIdFromHash(window.location.hash)
      if (!id || !rowsRef.current.some((r) => r.detachmentId === id)) return // unknown id: do nothing
      setQ('') // a search that hides the row must not hide the target of the link
      setReveal(id)
    }
    read()
    window.addEventListener('hashchange', read)
    return () => window.removeEventListener('hashchange', read)
  }, [])

  // Step 2: with the search cleared, jump to the page holding the row; once it is rendered, scroll / ring / (editor) focus it.
  useEffect(() => {
    if (!reveal) return
    const idx = filtered.findIndex((r) => r.detachmentId === reveal)
    if (idx < 0) return // the cleared search has not been applied yet
    const wantPage = Math.floor(idx / PAGE_SIZE)
    if (wantPage !== safePage) { setPage(wantPage); return }
    setReveal(null)
    setHighlightId(reveal)
    if (canEdit) { setEditing(reveal); setFocusId(reveal) }
    document.getElementById(`det-${reveal}`)?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
  }, [reveal, filtered, safePage, canEdit])

  // The editor is conditionally mounted: focus its target input only after the render that opened it.
  useEffect(() => {
    if (!focusId) return
    document.getElementById(`det-${focusId}`)?.querySelector<HTMLInputElement>('input[name="target_value"]')?.focus()
    setFocusId(null)
  }, [focusId, editing])

  // The ring fades on its own. (A timer in an effect, never the clock in render.)
  useEffect(() => {
    if (!highlightId) return
    const t = setTimeout(() => setHighlightId(null), HIGHLIGHT_MS)
    return () => clearTimeout(t)
  }, [highlightId])

  const withTarget = rows.filter((r) => r.target != null).length

  // The export half of the round-trip. `Detachment ID` and `Target` are the
  // two columns the importer matches on; `Current backlog` rides along so the
  // owner can set numbers against what is actually there without a second tab.
  const csvRows = useMemo(
    () => filtered.map((r) => ({
      detachment_id: r.detachmentId,
      detachment: r.detachmentName,
      backlog: r.backlog,
      guards: r.guards,
      target: r.target ?? '',
      target_month: r.targetMonth ?? '',
    })),
    [filtered],
  )
  const csvColumns = useMemo<ColumnDef<(typeof csvRows)[number]>[]>(() => [
    { label: 'Detachment ID', field: 'detachment_id' },
    { label: 'Detachment', field: 'detachment' },
    { label: 'Current backlog', field: 'backlog' },
    { label: 'Guards', field: 'guards' },
    { label: 'Target', field: 'target' },
    { label: 'Target month', field: 'target_month' },
  ], [])

  return (
    <div className="space-y-6">
      {/* ── Bulk paths ─────────────────────────────────────────────── */}
      {canEdit && (
        <div className="grid gap-4 md:grid-cols-2">
          <form action={seedAction} className="rounded-md border border-gray-200 bg-white p-4 space-y-3">
            <div>
              <h2 className="text-sm font-semibold text-gray-900">Seed from the current backlog</h2>
              <p className="text-xs text-gray-500">
                Sets every site&apos;s target to a percentage cut of what it carries today.
                Sites with no backlog are skipped — a 0 target on a clean site is a permanent
                &ldquo;met&rdquo; row nobody can act on.
              </p>
            </div>
            <div className="flex flex-wrap items-end gap-3">
              <div>
                <label htmlFor="seed-cut" className="block text-xs font-medium text-gray-700">Cut each backlog by</label>
                <div className="mt-1 flex items-center gap-1">
                  <input
                    id="seed-cut"
                    name="cut_percent"
                    type="number"
                    min={1}
                    max={99}
                    step={1}
                    required
                    defaultValue={25}
                    className={cn(TAP_MD, 'w-20 rounded-md border border-gray-300 px-2 py-1.5 text-base md:text-sm tabular-nums')}
                  />
                  <span className="text-sm text-gray-500">%</span>
                </div>
              </div>
              <div>
                <label htmlFor="seed-month" className="block text-xs font-medium text-gray-700">By month</label>
                <input
                  id="seed-month"
                  name="target_month"
                  type="month"
                  required
                  defaultValue={defaultMonth}
                  className={cn(TAP_MD, 'mt-1 rounded-md border border-gray-300 px-2 py-1.5 text-base md:text-sm')}
                />
              </div>
            </div>
            <p className="text-[11px] text-gray-400">
              Common cuts: {DOC201_SEED_CUT_PRESETS.join('% · ')}%
            </p>
            <label className={cn(TAP_MD, 'flex items-center gap-2 text-xs text-gray-700')}>
              {/* tap-ok: native checkbox — the wrapping <label> above carries TAP_MD and forwards the tap */}
              <input type="checkbox" name="overwrite" className="rounded border-gray-300" />
              Also overwrite sites that already have a target
            </label>
            <button
              type="submit"
              disabled={seeding}
              className={cn(TAP_MD, 'rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50')}
            >
              {seeding ? 'Seeding…' : 'Seed targets'}
            </button>
          </form>

          <form action={csvAction} className="rounded-md border border-gray-200 bg-white p-4 space-y-3">
            <div>
              <h2 className="text-sm font-semibold text-gray-900">Paste a CSV back</h2>
              <p className="text-xs text-gray-500">
                Export below, set the Target column in a spreadsheet, paste the whole thing back.
                Columns are matched by header name, so reordering or adding columns is fine. Rows
                with an empty Target are left alone.
              </p>
            </div>
            <textarea
              name="csv"
              required
              rows={5}
              placeholder="Detachment ID,Detachment,Current backlog,Guards,Target,Target month&#10;53650979-…,UP-Ayala TechnoHub,612,153,450,2026-12"
              className={cn(TAP_MD, 'w-full rounded-md border border-gray-300 px-2 py-1.5 font-mono text-base md:text-[11px]')}
            />
            <div>
              <label htmlFor="csv-month" className="block text-xs font-medium text-gray-700">
                Month for rows with no month column
              </label>
              <input
                id="csv-month"
                name="target_month"
                type="month"
                required
                defaultValue={defaultMonth}
                className={cn(TAP_MD, 'mt-1 rounded-md border border-gray-300 px-2 py-1.5 text-base md:text-sm')}
              />
            </div>
            <button
              type="submit"
              disabled={importing}
              className={cn(TAP_MD, 'rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50')}
            >
              {importing ? 'Applying…' : 'Apply CSV'}
            </button>
          </form>
        </div>
      )}

      {/* ── The table ──────────────────────────────────────────────── */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label htmlFor="target-search" className="block text-xs font-medium text-gray-700">Find a detachment</label>
              <input
                id="target-search"
                type="search"
                value={q}
                onChange={(e) => { setQ(e.target.value); setPage(0) }}
                placeholder="Name contains…"
                className={cn(TAP_MD, 'mt-1 w-56 rounded-md border border-gray-300 px-2 py-1.5 text-base md:text-sm')}
              />
            </div>
            <div>
              <label htmlFor="target-sort" className="block text-xs font-medium text-gray-700">Sort by</label>
              <select
                id="target-sort"
                value={sort}
                onChange={(e) => { setSort(e.target.value as typeof sort); setPage(0) }}
                className={cn(TAP_SELECT_MD, 'mt-1 rounded-md border border-gray-300 px-2 py-1.5 text-base md:text-sm')}
              >
                <option value="backlog">Raw backlog</option>
                <option value="distance">Distance to target</option>
                <option value="name">Name</option>
              </select>
            </div>
            <p className="pb-1.5 text-xs text-gray-500">
              {withTarget} of {rows.length} sites have a target
            </p>
          </div>
          <div className="flex items-center gap-2">
            <ListExportMenu<(typeof csvRows)[number]>
              label="Per-detachment backlog targets"
              csv={{ filename: 'doc201-detachment-targets', columns: csvColumns, rows: csvRows }}
            />
            {canEdit && withTarget > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => startBusy(async () => {
                  const res = await clearAllDetachmentTargets()
                  if (res.error) toast.error(res.error)
                  else toast.success(res.message ?? 'Cleared.')
                })}
                className={cn(TAP_MD, 'rounded-md border border-red-200 px-2.5 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50')}
              >
                Clear all targets
              </button>
            )}
          </div>
        </div>

        {/* `relative` keeps the sr-only header label inside this scroller: an
            absolute child escapes an unpositioned scroller and widens the page
            (the supervisors-portal TabBadge bug, 2026-10-06). */}
        <div className="relative overflow-x-auto rounded-md border border-gray-200">
          <table className="min-w-full divide-y divide-gray-200 text-sm">
            <thead className="bg-gray-50 text-gray-600">
              <tr>
                <th className="px-3 py-2 text-left font-medium">Detachment</th>
                <th className="px-3 py-2 text-right font-medium">Backlog</th>
                <th className="px-3 py-2 text-right font-medium">Guards</th>
                <th className="px-3 py-2 text-right font-medium">Target</th>
                <th className="px-3 py-2 text-left font-medium">By</th>
                <th className="px-3 py-2 text-left font-medium">Distance</th>
                {canEdit && <th className="px-3 py-2 text-right font-medium"><span className="sr-only">Edit</span></th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {pageRows.map((r) => (
                <tr
                  key={r.detachmentId}
                  id={`det-${r.detachmentId}`}
                  data-highlighted={r.detachmentId === highlightId ? 'true' : undefined}
                  className={cn('scroll-mt-24 transition-colors', r.detachmentId === highlightId && 'bg-blue-50 outline outline-2 -outline-offset-2 outline-blue-400')}
                >
                  <td className="px-3 py-2 font-medium text-gray-900">
                    <a
                      href={`/dashboard/admin/deployment/expiring-files/detachment/${r.detachmentId}`}
                      className={cn(TAP_MD, 'inline-flex items-center rounded underline-offset-2 hover:underline')}
                    >
                      {r.detachmentName}
                    </a>
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums font-semibold text-red-700">
                    {r.backlog.toLocaleString('en-PH')}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-gray-600">{r.guards}</td>
                  <td className="px-3 py-2 text-right tabular-nums text-gray-900">
                    {r.target == null ? <span className="text-gray-300">—</span> : r.target.toLocaleString('en-PH')}
                  </td>
                  <td className="px-3 py-2 text-xs text-gray-600">
                    {r.targetMonth ? monthLabel(r.targetMonth) : <span className="text-gray-300">—</span>}
                  </td>
                  <td className="px-3 py-2 text-xs"><DistanceCell row={r} /></td>
                  {canEdit && (
                    <td className="px-3 py-2 text-right whitespace-nowrap">
                      {editing === r.detachmentId ? (
                        <form
                          action={rowAction}
                          onSubmit={() => setEditing(null)}
                          className="flex items-center justify-end gap-1"
                        >
                          <input type="hidden" name="detachment_id" value={r.detachmentId} />
                          <input
                            name="target_value"
                            type="number"
                            min={0}
                            max={DOC201_BACKLOG_TARGET_MAX}
                            step={1}
                            required
                            autoFocus
                            defaultValue={r.target ?? ''}
                            aria-label={`Target for ${r.detachmentName}`}
                            className={cn(TAP_MD, 'w-20 rounded-md border border-gray-300 px-1.5 py-1 text-base md:text-xs tabular-nums')}
                          />
                          <input
                            name="target_month"
                            type="month"
                            required
                            defaultValue={r.targetMonth ?? defaultMonth}
                            aria-label={`Target month for ${r.detachmentName}`}
                            className={cn(TAP_MD, 'rounded-md border border-gray-300 px-1.5 py-1 text-base md:text-xs')}
                          />
                          <button
                            type="submit"
                            disabled={savingRow}
                            className={cn(TAP_MD, 'rounded-md bg-blue-600 px-2 py-1 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50')}
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditing(null)}
                            className={cn(TAP_MD, 'rounded-md px-1.5 py-1 text-xs text-gray-600 hover:bg-gray-100')}
                          >
                            Cancel
                          </button>
                        </form>
                      ) : (
                        <span className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setEditing(r.detachmentId)}
                            className={cn(TAP_MD, 'rounded text-xs font-medium text-blue-700 underline-offset-2 hover:underline')}
                          >
                            {r.target == null ? 'Set' : 'Edit'}
                          </button>
                          {r.target != null && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => startBusy(async () => {
                                const res = await clearDetachmentTarget(r.detachmentId)
                                if (res.error) toast.error(res.error)
                                else toast.success(res.message ?? 'Cleared.')
                              })}
                              className={cn(TAP_MD, 'rounded text-xs font-medium text-red-700 underline-offset-2 hover:underline disabled:opacity-50')}
                            >
                              Clear
                            </button>
                          )}
                        </span>
                      )}
                    </td>
                  )}
                </tr>
              ))}
              {pageRows.length === 0 && (
                <tr>
                  <td colSpan={canEdit ? 7 : 6} className="px-3 py-6 text-center text-sm text-gray-500">
                    No detachment matches that name.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {pages > 1 && (
          <div className="flex items-center justify-between text-sm">
            <span className="tabular-nums text-gray-600">
              Page {safePage + 1} of {pages} · {filtered.length} detachments
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={safePage === 0}
                onClick={() => setPage(safePage - 1)}
                className={cn(TAP_MD, 'rounded-md border px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50')}
              >
                Prev
              </button>
              <button
                type="button"
                disabled={safePage + 1 >= pages}
                onClick={() => setPage(safePage + 1)}
                className={cn(TAP_MD, 'rounded-md border px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50')}
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
