'use client'

import { useMemo, useState, useTransition } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import type { EmployeeSearchResult } from '@/lib/employee-search'
import type { DetachmentSearchResult } from '@/lib/detachment-search'
import { isMovementBlockedForTerminalGuard } from '@/lib/quick-file/available-types'
import {
  previewMovementImport,
  commitMovementImport,
  type PreviewRow,
  type CommitRow,
  type CommitResult,
} from './actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const ISSUE_LABEL: Record<string, { text: string; cls: string }> = {
  not_found:         { text: 'No match',        cls: 'bg-red-100 text-red-800' },
  ambiguous:         { text: 'Ambiguous',       cls: 'bg-amber-100 text-amber-800' },
  no_detachment:     { text: 'No detachment',   cls: 'bg-amber-100 text-amber-800' },
  no_date:           { text: 'No date',         cls: 'bg-amber-100 text-amber-800' },
  needs_end_date:    { text: 'Needs end date',  cls: 'bg-amber-100 text-amber-800' },
  already_in_status: { text: 'Already set',     cls: 'bg-gray-100 text-gray-600' },
  guard_terminal:    { text: 'Guard has left',  cls: 'bg-red-100 text-red-800' },
  name_mismatch:        { text: 'Name ≠ code',     cls: 'bg-red-100 text-red-800' },
  name_conflict:        { text: 'Name → other guard', cls: 'bg-red-100 text-red-800' },
  name_surname_differs: { text: 'Surname differs', cls: 'bg-amber-100 text-amber-800' },
  onboarding_skip:   { text: 'Onboarding',      cls: 'bg-gray-100 text-gray-500' },
  in_both_sections:  { text: 'Out + returned', cls: 'bg-sky-100 text-sky-800' },
}

const SECTION_BADGE: Record<string, { text: string; cls: string }> = {
  deployed: { text: 'Deployed (return)', cls: 'bg-green-100 text-green-800' },
  out:      { text: 'Out',               cls: 'bg-purple-100 text-purple-800' },
}

// Manual overrides set via the inline pickers (item: unresolved-row rescue).
type GuardPick = { id: string; name: string; code: string | null; status: string | null; detId: string | null; detName: string | null }
type DetPick = { id: string; name: string }

// Commit in small batches so the user sees live progress and no single
// server-action call runs long enough to hit the function timeout.
// Exported so the refresh test sizes its fixtures from the real value.
export const COMMIT_BATCH_SIZE = 5

function Spinner() {
  return (
    <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
    </svg>
  )
}

export default function ImportClient() {
  const safeRefresh = useSafeRefresh()
  const [text, setText] = useState('')
  const [rows, setRows] = useState<PreviewRow[] | null>(null)
  const [skipped, setSkipped] = useState(0)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [endEdits, setEndEdits] = useState<Record<number, string>>({})
  const [effEdits, setEffEdits] = useState<Record<number, string>>({})
  const [remarkEdits, setRemarkEdits] = useState<Record<number, string>>({})
  const [guardPicks, setGuardPicks] = useState<Record<number, GuardPick>>({})
  const [detPicks, setDetPicks] = useState<Record<number, DetPick>>({})
  const [results, setResults] = useState<CommitResult | null>(null)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [isPreviewing, startPreview] = useTransition()
  const [isCommitting, startCommit] = useTransition()

  // ── Effective (override-aware) guard / detachment per row ──────────────────
  function effGuard(r: PreviewRow): { id: string | null; name: string | null; code: string | null } {
    const gp = guardPicks[r.rowNum]
    if (gp) return { id: gp.id, name: gp.name, code: gp.code }
    return { id: r.guardId, name: r.guardName, code: r.guardCode }
  }
  function effDet(r: PreviewRow): { id: string | null; name: string | null } {
    const dp = detPicks[r.rowNum]
    if (dp) return { id: dp.id, name: dp.name }
    const gp = guardPicks[r.rowNum]
    if (gp) return { id: gp.detId, name: gp.detName } // a manually-picked guard brings their own detachment
    return { id: r.detachmentId, name: r.detachmentName }
  }
  // Terminal (permanently-out) guard: recomputed client-side rather than read
  // off r.issues, because the inline rescue picker searches with
  // activeOnly:false — an override can BOTH clear the server's flag (picked a
  // live guard) and introduce it (picked a guard who has left). Server-side
  // previewMovementImport + submitMovement enforce the same rule.
  function isTerminalBlocked(r: PreviewRow): boolean {
    if (!r.movementType || r.movementType === 'skip') return false
    const gp = guardPicks[r.rowNum]
    return isMovementBlockedForTerminalGuard(r.movementType, gp ? gp.status : r.currentStatus)
  }
  // The sheet's name for a code-matched row bears no resemblance to the guard
  // that code resolved to — the adjacent-code trap. Cleared by an override:
  // picking a guard by hand is a deliberate choice, not a code collision.
  function isNameMismatched(r: PreviewRow): boolean {
    if (guardPicks[r.rowNum]) return false
    return r.issues.includes('name_mismatch') || r.issues.includes('name_conflict')
  }
  function isImportable(r: PreviewRow): boolean {
    if (r.movementType === 'skip') return false
    const g = effGuard(r)
    const d = effDet(r)
    if (!g.id || !d.id) return false
    if (!r.effectiveDate && !effEdits[r.rowNum]) return false
    if (r.issues.includes('needs_end_date') && !endEdits[r.rowNum]) return false
    if (isTerminalBlocked(r)) return false
    if (isNameMismatched(r)) return false
    return true
  }

  function runPreview() {
    setResults(null)
    setProgress(null)
    startPreview(async () => {
      const res = await previewMovementImport(text)
      // The server answered; a preview writes and revalidates nothing, so a refresh an earlier rejected import owed runs here (once).
      const owed = noteServerReached()
      if (!res.ok) { toast.error(res.error); if (owed) await safeRefresh(); return }
      setRows(res.rows)
      setSkipped(res.skippedLines)
      setGuardPicks({})
      setDetPicks({})
      // Pre-select every importable row (no overrides/edits yet at preview
      // time). A guard in BOTH sections is the normal transition-day pair
      // (leave + return) — both rows import.
      const blockers = ['not_found', 'ambiguous', 'no_detachment', 'no_date', 'needs_end_date', 'guard_terminal', 'name_mismatch', 'name_conflict']
      const next = new Set<number>()
      for (const r of res.rows) {
        if (r.movementType !== 'skip' && r.guardId && r.detachmentId &&
            !r.issues.some((i) => blockers.includes(i))) {
          next.add(r.rowNum)
        }
      }
      setSelected(next)
      setEndEdits({})
      setEffEdits({})
      // Seed the editable remarks from the sheet's Update/Remarks column.
      const seed: Record<number, string> = {}
      for (const r of res.rows) if (r.remarks) seed[r.rowNum] = r.remarks
      setRemarkEdits(seed)
      if (res.rows.length === 0) toast.message('No recognizable movement rows found.')
      if (owed) await safeRefresh()
    })
  }

  function toggle(rowNum: number) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(rowNum)) next.delete(rowNum); else next.add(rowNum)
      return next
    })
  }

  // Apply the server's suggestion (the guard the SHEET'S name resolves to) as if
  // it had been chosen in the rescue picker — same override path, so every
  // downstream check (terminal status, name flags, detachment) recomputes.
  function pickSuggested(r: PreviewRow) {
    const s = r.suggestedGuard
    if (!s) return
    setGuardPicks((prev) => ({
      ...prev,
      [r.rowNum]: {
        id: s.id, name: s.name, code: s.code, status: s.status,
        detId: s.detachmentId, detName: s.detachmentName,
      },
    }))
    setSelected((prev) => new Set(prev).add(r.rowNum))
  }

  function pickGuard(r: PreviewRow, emp: EmployeeSearchResult | null) {
    setGuardPicks((prev) => {
      const next = { ...prev }
      if (emp) {
        next[r.rowNum] = {
          id: emp.id, name: emp.full_name, code: emp.guard_code, status: emp.status,
          detId: emp.detachment_id, detName: emp.detachment_name,
        }
      } else {
        delete next[r.rowNum]
      }
      return next
    })
    // A freshly-resolved row should default to selected.
    if (emp) setSelected((prev) => new Set(prev).add(r.rowNum))
  }

  function pickDet(r: PreviewRow, det: DetachmentSearchResult | null) {
    setDetPicks((prev) => {
      const next = { ...prev }
      if (det) next[r.rowNum] = { id: det.id, name: det.name }
      else delete next[r.rowNum]
      return next
    })
    if (det) setSelected((prev) => new Set(prev).add(r.rowNum))
  }

  const resultByRow = useMemo(() => {
    const m = new Map<number, { ok: boolean; error?: string; isDuplicate?: boolean }>()
    results?.results.forEach((r) => m.set(r.rowNum, r))
    return m
  }, [results])

  // Already-imported rows leave the selectable pool — clicking Import again
  // must never re-file them.
  const selectableRowNums = useMemo(() => {
    if (!rows) return []
    return rows
      .filter((r) => isImportable(r) && !resultByRow.get(r.rowNum)?.ok)
      .map((r) => r.rowNum)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, endEdits, effEdits, guardPicks, detPicks, resultByRow])

  const allSelected = selectableRowNums.length > 0 && selectableRowNums.every((n) => selected.has(n))

  function toggleAll() {
    setSelected(allSelected ? new Set() : new Set(selectableRowNums))
  }

  function runCommit() {
    if (!rows) return
    // File OUT rows before DEPLOYED rows: a guard on the transition day has
    // BOTH a leave (OUT) and a return (DEPLOYED) row — applying the return
    // last is what leaves their final status on_duty. Stable sort keeps the
    // sheet order within each section.
    const toImport: CommitRow[] = rows
      .filter((r) => selected.has(r.rowNum) && selectableRowNums.includes(r.rowNum))
      .sort((a, b) => (a.section === 'deployed' ? 1 : 0) - (b.section === 'deployed' ? 1 : 0))
      .map((r) => ({
        rowNum: r.rowNum,
        guardId: effGuard(r).id!,
        detachmentId: effDet(r).id!,
        movementType: r.movementType!,
        effectiveDate: effEdits[r.rowNum] || r.effectiveDate!,
        expectedReturn: endEdits[r.rowNum] || r.expectedReturn || null,
        reason: r.reason,
        remarks: remarkEdits[r.rowNum] ?? r.remarks,
      }))
    if (toImport.length === 0) { toast.error('No importable rows selected.'); return }

    setProgress({ done: 0, total: toImport.length })
    startCommit(async () => {
      // Carry over earlier results (e.g. a retry after partial failures) so
      // already-imported rows keep their green chip.
      const carried = (results?.results ?? []).filter(
        (prev) => !toImport.some((t) => t.rowNum === prev.rowNum),
      )
      let stopped = false
      let signedOut = false
      let completedBatches = 0
      const acc: CommitResult = {
        ok: true,
        results: [...carried],
        imported: carried.filter((r) => r.ok).length,
        failed: carried.filter((r) => !r.ok).length,
      }
      // A batch that REJECTS (network drop, deploy invalidating the action id)
      // throws out of the loop with earlier batches already saved server-side.
      // The finally below still runs the selection/toast bookkeeping for what
      // completed and the single refresh, so the page repaints either way.
      try {
        for (let i = 0; i < toImport.length; i += COMMIT_BATCH_SIZE) {
          const batch = toImport.slice(i, i + COMMIT_BATCH_SIZE)
          const res = await commitMovementImport(batch)
          noteServerReached() // the single repaint in the finally below covers any refresh an earlier failure still owed
          acc.results.push(...res.results)
          acc.imported += res.imported
          acc.failed += res.failed
          acc.ok = acc.failed === 0
          setResults({ ...acc, results: [...acc.results] })
          setProgress({ done: Math.min(i + batch.length, toImport.length), total: toImport.length })
          completedBatches += 1
        }
      } catch (err) {
        addBreadcrumbLazy('action.rejected', 'gm-import:commit')
        stopped = true
        signedOut = isSignedOutRejection(err)
        toast.error(actionFailureText(err, 'Import stopped part-way — check your connection and try again. Rows marked imported are saved; re-check the rest.'))
      } finally {
        // Drop the imported rows from the selection so a second click can't
        // double-file them; failed rows stay selected for an easy retry.
        const succeeded = new Set(acc.results.filter((r) => r.ok).map((r) => r.rowNum))
        setSelected((prev) => new Set(Array.from(prev).filter((n) => !succeeded.has(n))))
        // Summarise what completed — also on a rejected batch (batches before it saved), where
        // the neutral warning form is used even with 0 failed so it doesn't read as a clean
        // success next to the stop message. Nothing completed → nothing to summarise.
        if (!stopped || completedBatches > 0) {
          if (acc.failed === 0 && !stopped) toast.success(`Imported ${acc.imported} movement${acc.imported === 1 ? '' : 's'}.`)
          else toast.warning(`${acc.imported} imported, ${acc.failed} failed.`)
        }
        // The action revalidates nothing (one render per click) — this is the
        // page's only repaint, and it must run on the rejected-batch path too:
        // batches already committed changed the data. It goes through the safe refresh
        // (inside the transition, so the import controls stay locked until it is decided):
        // an unreachable server skips it and says so instead of hard-reloading the page.
        // Signed out: the re-read would redirect to /login and drop the parsed preview, results and selection.
        if (signedOut) { /* no re-read */ } else await safeRefresh({ startTransition: startCommit })
      }
    })
  }

  const importableCount = selectableRowNums.filter((n) => selected.has(n)).length
  const dupCount = results ? results.results.filter((r) => r.ok && r.isDuplicate).length : 0
  const commitDone = results !== null && !isCommitting

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-gray-200 bg-white p-4">
        <label className="block text-sm font-medium text-gray-900 mb-1">
          Paste the daily sheet
        </label>
        <p className="text-xs text-gray-500 mb-2">
          Copy the rows straight from Google Sheets (include the{' '}
          <span className="font-medium">DEPLOYED</span> and{' '}
          <span className="font-medium">OUT GUARDS</span> section headers — they
          tell the importer who <em>returned</em> vs who is <em>going out</em>).
          Section headers, the legend, and the cellphone column are ignored.
        </p>
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={8}
          placeholder={'1. DEPLOYED  (Given assignment order)\n9000000280\t4563\tSL\tKatiya, Ragu Rosauro C.\tANZ Libis\tShoulder pain\tMay 26\tMay 28\nOUT GUARDS\n...'}
          className={cn(TAP_MD, 'w-full rounded-md border border-gray-300 px-3 py-2 font-mono text-base md:text-xs focus:outline-none focus:ring-2 focus:ring-blue-500')}
        />
        <div className="mt-2 flex items-center gap-3">
          <button
            type="button"
            onClick={runPreview}
            disabled={!text.trim() || isPreviewing}
            className={cn(TAP_MD, 'inline-flex items-center gap-2 rounded-md bg-blue-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50')}
          >
            {isPreviewing && <Spinner />}
            {isPreviewing ? 'Parsing…' : 'Preview'}
          </button>
          {rows && (
            <span className="text-xs text-gray-500">
              {rows.length} recognized · {skipped} line{skipped === 1 ? '' : 's'} skipped
            </span>
          )}
        </div>
      </div>

      {rows && rows.length > 0 && (
        <div className="rounded-lg border border-gray-200 bg-white overflow-hidden">
          <div className="flex items-center justify-between gap-3 border-b border-gray-200 bg-gray-50 px-3 py-2">
            <span className="text-sm font-medium text-gray-900">
              Preview — {importableCount} of {selectableRowNums.length} importable selected
            </span>
            <button
              type="button"
              onClick={runCommit}
              disabled={importableCount === 0 || isCommitting}
              className={cn(TAP_MD, 'inline-flex items-center gap-2 rounded-md bg-green-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-green-700 disabled:opacity-50')}
            >
              {isCommitting && <Spinner />}
              {isCommitting
                ? `Importing ${progress ? `${progress.done} of ${progress.total}` : ''}…`
                : `Import ${importableCount} selected`}
            </button>
          </div>
          {isCommitting && progress && (
            <div className="h-1 bg-gray-100">
              <div
                className="h-1 bg-green-500 transition-all duration-300"
                style={{ width: `${Math.max(4, Math.round((progress.done / progress.total) * 100))}%` }}
              />
            </div>
          )}
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-xs uppercase text-gray-500 bg-gray-50 border-b border-gray-200">
                <tr>
                  <th className="w-8 px-2 py-2">
                    {/* tap-ok: control inside the dense bulk-import review grid (9 compact columns, overflow-x-auto, no phone layout — a desk-only paste-and-reconcile tool) whose row must not grow; desk-only is an ACCEPTED cost, not an oversight, and page.tsx now says so on the phone */}
                    <input type="checkbox" checked={allSelected} onChange={toggleAll} aria-label="Select all importable" />
                  </th>
                  <th className="px-3 py-2 text-left">Guard</th>
                  <th className="px-3 py-2 text-left">Section</th>
                  <th className="px-3 py-2 text-left">Movement</th>
                  <th className="px-3 py-2 text-left">Detachment</th>
                  <th className="px-3 py-2 text-left">Effective</th>
                  <th className="px-3 py-2 text-left">End</th>
                  <th className="px-3 py-2 text-left">Remarks</th>
                  <th className="px-3 py-2 text-left">Flags</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {rows.map((r) => {
                  const endEdit = endEdits[r.rowNum]
                  const effEdit = effEdits[r.rowNum]
                  const result = resultByRow.get(r.rowNum)
                  const g = effGuard(r)
                  const d = effDet(r)
                  const importable = isImportable(r) && !result?.ok
                  const terminalBlocked = isTerminalBlocked(r)
                  const nameMismatched = isNameMismatched(r)
                  // Which inline pickers this row needs (after overrides).
                  // A terminal-blocked row also gets the rescue picker: the usual
                  // cause is a code that matched the wrong (departed) guard, and
                  // swapping in the intended one is the fix. A name-mismatched
                  // row gets it for the same reason — the code found *a* guard,
                  // just not the one this row is about.
                  const needGuard = !result?.ok && r.movementType !== 'skip' && (!g.id || terminalBlocked || nameMismatched)
                  const needDet = !result?.ok && r.movementType !== 'skip' && !!g.id && !d.id
                  // Issues already resolved by an override shouldn't still show.
                  const liveIssues = r.issues.filter((i) => {
                    if (g.id && (i === 'not_found' || i === 'ambiguous')) return false
                    if (d.id && i === 'no_detachment') return false
                    if (i === 'guard_terminal') return terminalBlocked
                    // Both name flags are about the CODE match; a hand-picked
                    // guard retires them.
                    if (i === 'name_mismatch' || i === 'name_conflict' || i === 'name_surname_differs') return !guardPicks[r.rowNum]
                    return true
                  })
                  // An override can also INTRODUCE the flag (picked a guard who has left).
                  if (terminalBlocked && !liveIssues.includes('guard_terminal')) liveIssues.push('guard_terminal')
                  return (
                    <FragmentRow key={r.rowNum}>
                      <tr className={result ? (result.ok ? 'bg-green-50' : 'bg-red-50') : importable ? '' : 'bg-gray-50/50'}>
                        <td className="px-2 py-2 align-top">
                          {/* tap-ok: control inside the dense bulk-import review grid (9 compact columns, overflow-x-auto, no phone layout) whose row must not grow; desk-only is an ACCEPTED cost, not an oversight, and page.tsx now says so on the phone */}
                          <input
                            type="checkbox"
                            checked={selected.has(r.rowNum) && importable}
                            disabled={!importable}
                            onChange={() => toggle(r.rowNum)}
                            aria-label={`Select row ${r.rowNum}`}
                          />
                        </td>
                        <td className="px-3 py-2 align-top">
                          {g.name ? (
                            <div>
                              <div className="font-medium text-gray-900">{g.name}</div>
                              <div className="text-[11px] text-gray-500">
                                {g.code && <span className="font-mono">{g.code}</span>}
                                {guardPicks[r.rowNum] && <span className="ml-1 text-emerald-600">(chosen)</span>}
                                {!guardPicks[r.rowNum] && r.matchKind === 'name' && <span className="ml-1 text-amber-600">(matched by name)</span>}
                                {!guardPicks[r.rowNum] && r.matchKind === 'prev_code' && <span className="ml-1 text-amber-600">(matched by old code)</span>}
                              </div>
                              {/* Put the two names side by side — the whole point of
                                  the check is that nobody was comparing them. */}
                              {(liveIssues.includes('name_mismatch') || liveIssues.includes('name_conflict') || liveIssues.includes('name_surname_differs')) && (
                                <div className={`mt-0.5 text-[11px] ${liveIssues.includes('name_surname_differs') ? 'text-amber-700' : 'text-red-600'}`}>
                                  sheet says: <span className="font-medium">{r.sheetName}</span>
                                </div>
                              )}
                              {/* The sheet's own name resolved to somebody else —
                                  offer that guard as a one-click swap rather than
                                  making the admin retype a name we already found. */}
                              {!guardPicks[r.rowNum] && r.suggestedGuard && (
                                // tap-ok: control inside the dense bulk-import review grid (9 compact columns, overflow-x-auto, no phone layout) whose row must not grow; desk-only is an ACCEPTED cost, not an oversight, and page.tsx now says so on the phone
                                <button
                                  type="button"
                                  onClick={() => pickSuggested(r)}
                                  className="mt-1 rounded border border-emerald-300 bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-800 hover:bg-emerald-100"
                                  title="Use the guard the sheet's name resolves to"
                                >
                                  Use {r.suggestedGuard.name}
                                  {r.suggestedGuard.code && <span className="ml-1 font-mono">#{r.suggestedGuard.code}</span>}
                                </button>
                              )}
                            </div>
                          ) : (
                            <div className="text-gray-500">
                              <div className="line-through">{r.sheetName}</div>
                              <div className="text-[11px] text-red-600">
                                {r.matchKind === 'ambiguous' ? 'multiple matches — pick below' : 'not in system — pick below'}
                              </div>
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2 align-top">
                          {r.section && SECTION_BADGE[r.section] && (
                            <span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-medium ${SECTION_BADGE[r.section].cls}`}>
                              {SECTION_BADGE[r.section].text}
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2 align-top">
                          <div className="text-gray-900">{r.movementLabel}</div>
                          {r.section === 'deployed' && (
                            <div className="text-[11px] text-gray-500">from {r.statusRaw}</div>
                          )}
                        </td>
                        <td className="px-3 py-2 align-top text-gray-700">
                          {d.name ?? <span className="text-red-600">—</span>}
                          {detPicks[r.rowNum] && <span className="ml-1 text-[11px] text-emerald-600">(chosen)</span>}
                        </td>
                        <td className="px-3 py-2 align-top whitespace-nowrap text-gray-900">
                          {r.effectiveDate ?? (
                            g.id && r.movementType !== 'skip' ? (
                              // tap-ok: control inside the dense bulk-import review grid (9 compact columns, overflow-x-auto, no phone layout) whose row must not grow; desk-only is an ACCEPTED cost, not an oversight, and page.tsx now says so on the phone
                              <input
                                type="date"
                                value={effEdit ?? ''}
                                onChange={(e) => setEffEdits((prev) => ({ ...prev, [r.rowNum]: e.target.value }))}
                                title={r.section === 'deployed' ? 'Deployment / return date' : 'Effective date'}
                                className="rounded border border-amber-300 px-1.5 py-0.5 text-base md:text-xs"
                              />
                            ) : '—'
                          )}
                        </td>
                        <td className="px-3 py-2 align-top whitespace-nowrap">
                          {r.issues.includes('needs_end_date') ? (
                            // tap-ok: control inside the dense bulk-import review grid (9 compact columns, overflow-x-auto, no phone layout) whose row must not grow; desk-only is an ACCEPTED cost, not an oversight, and page.tsx now says so on the phone
                            <input
                              type="date"
                              value={endEdit ?? ''}
                              min={r.effectiveDate ?? undefined}
                              onChange={(e) => setEndEdits((prev) => ({ ...prev, [r.rowNum]: e.target.value }))}
                              className="rounded border border-amber-300 px-1.5 py-0.5 text-base md:text-xs"
                            />
                          ) : (
                            r.expectedReturn ?? '—'
                          )}
                        </td>
                        <td className="px-3 py-2 align-top">
                          {/* tap-ok: control inside the dense bulk-import review grid (9 compact columns, overflow-x-auto, no phone layout) whose row must not grow; desk-only is an ACCEPTED cost, not an oversight, and page.tsx now says so on the phone */}
                          <input
                            type="text"
                            value={remarkEdits[r.rowNum] ?? ''}
                            onChange={(e) => setRemarkEdits((prev) => ({ ...prev, [r.rowNum]: e.target.value }))}
                            placeholder="—"
                            title="Update / Remarks — filed to the movement's admin remarks (reviewer notes)"
                            className="w-36 rounded border border-gray-300 px-1.5 py-0.5 text-base md:text-xs"
                          />
                        </td>
                        <td className="px-3 py-2 align-top">
                          <div className="flex flex-wrap gap-1">
                            {result && (
                              <span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-medium ${result.ok ? 'bg-green-200 text-green-900' : 'bg-red-200 text-red-900'}`}>
                                {result.ok ? (result.isDuplicate ? 'Imported (dup-flagged)' : 'Imported') : (result.error ?? 'Failed')}
                              </span>
                            )}
                            {!result && liveIssues.map((i) => ISSUE_LABEL[i] && (
                              <span key={i} className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-medium ${ISSUE_LABEL[i].cls}`}>
                                {ISSUE_LABEL[i].text}
                              </span>
                            ))}
                          </div>
                        </td>
                      </tr>
                      {(needGuard || needDet) && (
                        <tr className="bg-amber-50/40">
                          <td />
                          <td colSpan={8} className="px-3 pb-3 pt-1">
                            <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:gap-4">
                              {needGuard && (
                                <div className="min-w-0 flex-1">
                                  <div className="mb-1 text-[11px] font-medium text-amber-800">
                                    Pick the guard for &ldquo;{r.sheetName}&rdquo;
                                    {r.guardCode && <span className="ml-1 font-mono text-amber-600">#{r.guardCode}</span>}
                                  </div>
                                  <EmployeePicker
                                    name={`guard-${r.rowNum}`}
                                    placeholder="Search by name or guard code…"
                                    searchOpts={{ activeOnly: false }}
                                    recentKey="movement"
                                    inlineResults
                                    onChange={(emp) => pickGuard(r, emp)}
                                  />
                                </div>
                              )}
                              {needDet && (
                                <div className="min-w-0 flex-1">
                                  <div className="mb-1 text-[11px] font-medium text-amber-800">
                                    Pick the detachment for &ldquo;{r.sheetDetachment || '—'}&rdquo;
                                  </div>
                                  <DetachmentPicker
                                    name={`det-${r.rowNum}`}
                                    placeholder="Search detachment by name…"
                                    searchOpts={{ activeOnly: false }}
                                    recentKey="movement"
                                    onChange={(det) => pickDet(r, det)}
                                  />
                                </div>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </FragmentRow>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {commitDone && results && (
        results.failed === 0 ? (
          <div className="flex items-start gap-3 rounded-lg border border-green-200 bg-green-50 p-4 text-sm">
            <svg className="mt-0.5 h-5 w-5 shrink-0 text-green-600" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
              <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
            </svg>
            <div>
              <div className="font-medium text-green-900">
                Import successful — {results.imported} movement{results.imported === 1 ? '' : 's'} filed.
              </div>
              <div className="mt-0.5 text-green-800">
                {dupCount > 0 && (
                  <>{dupCount} flagged as possible duplicate{dupCount === 1 ? '' : 's'} (parked for review).{' '}</>
                )}
                See them in the{' '}
                {/* tap-ok: inline prose link mid-sentence — a 44px box would break the paragraph */}
                <Link href="/dashboard/admin/deployment/guard-movement" className="font-medium underline">Queue</Link>
                {' '}or the{' '}
                {/* tap-ok: inline prose link mid-sentence — a 44px box would break the paragraph */}
                <Link href="/dashboard/admin/deployment/guard-movement/tracker" className="font-medium underline">Out Guards tracker</Link>.
              </div>
            </div>
          </div>
        ) : (
          <div className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm">
            <svg className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
              <path fillRule="evenodd" d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 6a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 6zm0 9a1 1 0 100-2 1 1 0 000 2z" clipRule="evenodd" />
            </svg>
            <div>
              <div className="font-medium text-amber-900">
                {results.imported} imported, {results.failed} failed.
              </div>
              <div className="mt-0.5 text-amber-800">
                Failed rows stay selected with the error shown in their Flags column —
                fix the cause and click Import again to retry just those.
                Imported rows can&apos;t be re-filed.
              </div>
            </div>
          </div>
        )
      )}
    </div>
  )
}

// A keyed grouping wrapper so each preview row can render an optional
// second <tr> (the inline pickers) without an extra DOM node.
function FragmentRow({ children }: { children: React.ReactNode }) {
  return <>{children}</>
}
