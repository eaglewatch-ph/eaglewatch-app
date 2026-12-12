'use client'
import { useState, useTransition } from 'react'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { parseImport, commitImport, reviseImportPlan } from './actions'
import DiffPreview from './DiffPreview'
import DoneReconcilePanel from './DoneReconcilePanel'
import { deriveQuarterFromFilename } from '@/lib/mcdo-stores/import/quarter'
import { buildDiffCsv } from '@/lib/mcdo-stores/import/diff-csv'
import { conflictSeen, type ImportPlan, type ConflictDecision, type ImportField } from '@/lib/mcdo-stores/import/types'
import type { RevisionOp } from '@/lib/mcdo-stores/import/revise'
import type { ImportMatches } from './actions'

type Done = { counts: Record<string, number>; plan: ImportPlan; matches: ImportMatches }

function downloadDiffCsv(plan: ImportPlan) {
  const csv = buildDiffCsv(plan)
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `mcdo-import-diff-${plan.quarter.replace(/\s+/g, '-').toLowerCase()}.csv`
  a.click()
  URL.revokeObjectURL(url)
}

export default function ImportClient({ canEdit = false }: {
  /** Classification write axis for 'reports-sa', computed server-side in
   *  page.tsx and threaded down — never re-derived here. Defaults to false
   *  so an unthreaded caller fails closed. */
  canEdit?: boolean
}) {
  const [pending, start] = useTransition()
  const safeRefresh = useSafeRefresh()
  const [error, setError] = useState<string | null>(null)
  const [preview, setPreview] = useState<{ importId: string; plan: ImportPlan; /** The payload revision this preview was built from: sent back with Confirm and Revise. */ payloadRev: number; revisedKeys: Set<string> } | null>(null)
  const [done, setDone] = useState<Done | null>(null)
  const [decisions, setDecisions] = useState<Map<string, 'mine' | 'file'>>(new Map())
  const [confirmClose, setConfirmClose] = useState(false)
  const [confirmOlder, setConfirmOlder] = useState(false)
  const [blanksApplied, setBlanksApplied] = useState<Set<ImportField>>(new Set())
  const [quarter, setQuarter] = useState('')
  const [quarterTouched, setQuarterTouched] = useState(false)

  // A read-only admin can never reach parseImport (server-gated), so preview/done
  // state can never populate here — there is nothing this component can show.
  // Stays mounted (hooks above run unconditionally) but renders nothing.
  if (!canEdit) return null

  function onFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0]
    if (f && !quarterTouched) setQuarter(deriveQuarterFromFilename(f.name, new Date()))
  }

  function onUpload(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError(null)
    const fd = new FormData(e.currentTarget)
    // The file's own saved date from the browser: the fallback when the workbook carries none (the server validates it).
    const picked = fd.get('file')
    if (picked instanceof File && picked.lastModified) fd.set('fileLastModified', String(picked.lastModified))
    start(async () => {
      const res = await parseImport(fd)
      if ('error' in res) setError('message' in res ? res.message : res.error)
      else { setPreview({ importId: res.importId, plan: res.plan, payloadRev: res.payloadRev, revisedKeys: new Set() }); setDecisions(new Map()); setConfirmClose(false); setConfirmOlder(false); setBlanksApplied(new Set()) }
    })
  }

  // ONE path for every preview that replaces the one on screen (a revision, or a refusal that carries the preview as it is now): drop what no longer
  // applies and untick what the new plan may no longer ask for.
  function adoptPlan(nextPlan: ImportPlan, payloadRev: number, revisedKeys: string[] = []) {
    // Prune decisions whose key is no longer a conflict, and a File decision whose conflict now shows other field changes than the operator chose it on.
    const seenBefore = new Map((preview?.plan.changedConflict ?? []).map((c) => [c.key, conflictSeen(c.changes)]))
    const seenNow = new Map(nextPlan.changedConflict.map((c) => [c.key, conflictSeen(c.changes)]))
    setDecisions((m) => {
      const next = new Map<string, 'mine' | 'file'>()
      for (const [k, v] of m) if (seenNow.has(k) && (v === 'mine' || seenBefore.get(k) === seenNow.get(k))) next.set(k, v)
      return next
    })
    // Prune the same way decisions are pruned: a re-plan re-runs the whole classification, so a field the admin ticked can stop being `partial`
    // (a rescued row changes hadValue, an edit fills the last blank). The server ignores a stale opt-in either way, but a checkbox left ticked
    // against a section that no longer exists is a lie to the operator.
    const partialFields = new Set(nextPlan.columnBlanking.filter((c) => c.status === 'partial').map((c) => c.field))
    setBlanksApplied((prev) => new Set([...prev].filter((f) => partialFields.has(f))))
    // The close approval belongs to the stores it was given for: when the set of closures changes (even by one swapped store) or is no longer required, untick it.
    const before = new Set((preview?.plan.closed ?? []).map((c) => c.id))
    const sameClosures = nextPlan.closed.length === before.size && nextPlan.closed.every((c) => before.has(c.id))
    if (!nextPlan.completeness.closeConfirmRequired || !sameClosures) setConfirmClose(false)
    if (!nextPlan.olderFile) setConfirmOlder(false)
    // Functional updater so concurrent revises can't clobber accumulated keys
    setPreview((prev) => prev ? { importId: prev.importId, plan: nextPlan, payloadRev, revisedKeys: new Set([...prev.revisedKeys, ...revisedKeys]) } : null)
  }

  function onRevise(op: RevisionOp, onSuccess?: () => void) {
    if (!preview) return
    setError(null)
    start(async () => {
      const res = await reviseImportPlan({ importId: preview.importId, op, payloadRev: preview.payloadRev })
      if ('error' in res) {
        setError('message' in res ? (res as { message: string }).message : res.error)
        // Refused because the preview moved on: show the current one (and its revision) so the next edit applies to it.
        if ('plan' in res && res.plan && res.payloadRev !== undefined) adoptPlan(res.plan, res.payloadRev)
        return
      }
      adoptPlan(res.plan, res.payloadRev, res.revisedKeys)
      onSuccess?.()
    })
  }

  function onConfirm() {
    if (!preview) return; setError(null)
    // A File decision carries the field changes this screen shows for that row: the server takes the file's values only while they are still those.
    const shown = new Map(preview.plan.changedConflict.map((c) => [c.key, conflictSeen(c.changes)]))
    const decs: ConflictDecision[] = [...decisions].map(([key, take]) => (take === 'file' && shown.has(key) ? { key, take, seen: shown.get(key) } : { key, take }))
    start(async () => {
      // closeIds = the stores this preview shows closing: the server closes exactly these or asks for a new review.
      const res = await commitImport({ importId: preview.importId, decisions: decs, confirmClose, confirmOlder, applyBlanks: [...blanksApplied], closeIds: preview.plan.closed.map((c) => c.id), payloadRev: preview.payloadRev })
      if ('error' in res) {
        setError('message' in res ? res.message : res.error)
        if ('needConfirm' in res && res.needConfirm) {
          setConfirmClose(false)
          // The server wants the close approval but the preview did not know it (the closing threshold moved while the operator reviewed): show the
          // checkbox, or there would be no way to give it.
          setPreview((prev) => prev && !prev.plan.completeness.closeConfirmRequired ? { ...prev, plan: { ...prev.plan, completeness: { ...prev.plan.completeness, closeConfirmRequired: true } } } : prev)
        }
        if ('plan' in res && res.plan && res.payloadRev !== undefined) adoptPlan(res.plan, res.payloadRev)
        if ('needConfirmOlder' in res && res.needConfirmOlder) {
          setConfirmOlder(false)
          // The preview did not know the file was older (its advisory check failed, or the live data moved while the
          // operator reviewed it): show what the server found, or there would be no way to acknowledge it.
          const olderFile = res.olderFile
          if (olderFile) setPreview((prev) => prev ? { ...prev, plan: { ...prev.plan, olderFile } } : prev)
        }
      }
      else { setDone({ counts: res.counts, plan: res.plan, matches: res.matches }); setPreview(null); await safeRefresh({ startTransition: start }) }
    })
  }

  if (done) return (
    <div className="p-4 md:p-6 space-y-4">
      <div className="rounded-md border border-green-200 bg-green-50 p-4 text-sm text-green-800">
        Imported — {done.counts.new} new, {done.counts.changedClean + done.counts.changedConflict} updated, {done.counts.closed} closed, {done.counts.reopened} reopened.
      </div>
      <DoneReconcilePanel matches={done.matches} canEdit={canEdit} />
      <div className="flex items-center gap-4">
        <button type="button" onClick={() => setDone(null)} className="text-sm text-blue-700 hover:underline">Import another file</button>
        <button type="button" onClick={() => downloadDiffCsv(done.plan)} className="text-sm text-blue-700 hover:underline">Download diff CSV</button>
      </div>
    </div>
  )

  if (preview) return (
    <div className="p-4 md:p-6">
      {error && <p className="mb-3 rounded-md bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">{error}</p>}
      <DiffPreview plan={preview.plan} decisions={decisions} onDecision={(k, t) => setDecisions((m) => new Map(m).set(k, t))}
        confirmClose={confirmClose} onConfirmClose={setConfirmClose}
        confirmOlder={confirmOlder} onConfirmOlder={setConfirmOlder}
        onRevise={onRevise} busy={pending} revisedKeys={preview.revisedKeys} payloadRev={preview.payloadRev}
        canEdit={canEdit}
        blanksApplied={blanksApplied}
        onApplyBlanks={(field, apply) => setBlanksApplied((prev) => {
          const next = new Set(prev)
          if (apply) next.add(field); else next.delete(field)
          return next
        })} />
      <div className="mt-4 flex gap-3">
        <button type="button" disabled={pending || (!!preview.plan.olderFile && !confirmOlder)} onClick={onConfirm} className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{pending ? 'Importing…' : 'Confirm import'}</button>
        <button type="button" disabled={pending} onClick={() => setPreview(null)} className="rounded-md border border-gray-300 px-4 py-2 text-sm">Cancel</button>
        <button type="button" onClick={() => downloadDiffCsv(preview.plan)} className="rounded-md border border-gray-300 px-4 py-2 text-sm">Download diff CSV</button>
      </div>
    </div>
  )

  return (
    <form onSubmit={onUpload} className="p-4 md:p-6 max-w-lg space-y-4">
      {error && <p className="rounded-md bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">{error}</p>}
      <label className="block text-sm font-medium text-gray-700">Quarter label
        <input name="quarter" required value={quarter} onChange={(e) => { setQuarter(e.target.value); setQuarterTouched(true) }} placeholder="e.g. August 2026" className="mt-1 block w-full rounded-md border border-gray-300 px-3 py-2 text-sm" />
      </label>
      <label className="block text-sm font-medium text-gray-700">File
        <input name="file" type="file" accept=".xlsx,.xls,.csv" required onChange={onFileChange} className="mt-1 block w-full text-sm" />
        <span className="mt-1 block text-xs text-gray-500">McDonald&apos;s org-chart .xlsx, or a flat store export (.csv/.xlsx). The quarter fills in from the filename — edit if needed.</span>
      </label>
      <button disabled={pending} className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{pending ? 'Reading…' : 'Preview changes'}</button>
    </form>
  )
}
