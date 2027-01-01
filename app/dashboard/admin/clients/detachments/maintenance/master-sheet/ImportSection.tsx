'use client'

import { useMemo, useState } from 'react'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { fieldDef, type ImportField } from '@/lib/master-sheet/fields'
import { pickUnits, type ImportPreviewRow } from '@/lib/master-sheet/import-plan'
import { actionFailureText, failedText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export type ImportActions = {
  previewImport: () => Promise<{ previewId: string; runId: string; rows: ImportPreviewRow[] } | { error: string }>
  applyImport: (input: { previewId: string; picks: { sheetRowId: string; detachmentId: string; fields: ImportField[] }[] }) => Promise<
    { ok: true; updated: number; auditFailed: boolean } | { error: string; stale?: true }
  >
}

// The sheet name can differ from the paired app site's after a manual pairing.
const differs = (r: ImportPreviewRow) => r.detachmentName.trim().toLowerCase() !== r.name.trim().toLowerCase()

const show = (v: unknown): string => (v === null || v === undefined || v === '' ? '—' : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v))

/** Preview, tick, apply. `fill` units (the app is empty) start ticked; `change` units (the app differs) start unticked. */
export default function ImportSection({ canEdit, actions, onDone }: { canEdit: boolean; actions: ImportActions; onDone?: () => void }) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [preview, setPreview] = useState<{ previewId: string; rows: ImportPreviewRow[] } | null>(null)
  const [ticked, setTicked] = useState<Set<string>>(new Set())

  // A combined row previews once per linked site, so a tick is keyed by (sheet row, site, unit); JSON keeps free-text Row IDs unambiguous.
  const unitKey = (sheetRowId: string, detachmentId: string, key: string) => JSON.stringify([sheetRowId, detachmentId, key])
  const total = useMemo(() => preview?.rows.reduce((n, r) => n + pickUnits(r).length, 0) ?? 0, [preview])

  async function runPreview() {
    setBusy(true)
    setMessage(null)
    try {
      const res = await actions.previewImport()
      if ('error' in res) {
        setPreview(null)
        setMessage(res.error)
        return
      }
      setPreview({ previewId: res.previewId, rows: res.rows })
      setTicked(new Set(res.rows.flatMap((r) => pickUnits(r).filter((u) => u.kind === 'fill').map((u) => unitKey(r.sheetRowId, r.detachmentId, u.key)))))
    } catch (e) {
      setMessage(actionFailureText(e, failedText('Reading the sheet')))
    } finally {
      setBusy(false)
    }
  }

  async function apply() {
    if (!preview) return
    const picks = preview.rows
      .map((r) => ({ sheetRowId: r.sheetRowId, detachmentId: r.detachmentId, fields: pickUnits(r).filter((u) => ticked.has(unitKey(r.sheetRowId, r.detachmentId, u.key))).flatMap((u) => u.fields) }))
      .filter((p) => p.fields.length > 0)
    setBusy(true)
    try {
      const res = await actions.applyImport({ previewId: preview.previewId, picks })
      if ('error' in res) {
        setMessage(res.error)
        if (res.stale) setPreview(null)
        return
      }
      setMessage(`Applied to ${res.updated} detachment${res.updated === 1 ? '' : 's'}.${res.auditFailed ? ' (The audit note could not be saved.)' : ''}`)
      setPreview(null)
      // No refresh here: applyImport revalidates the page, so its response already carries the new data (#2916).
    } catch (e) {
      setMessage(actionFailureText(e, maybeDoneText('Applying the import', 'applied')))
      if (!isSignedOutRejection(e)) onDone?.()
    } finally {
      setBusy(false)
    }
  }

  return (
    <section aria-labelledby="ms-import" className="space-y-3">
      <h2 id="ms-import" className="text-lg font-semibold text-gray-900">Import</h2>
      <p className="text-sm text-gray-600">Fills batch and job specs from the sheet into paired detachments. Blank sheet cells never change the app; headcount is never imported.</p>
      {canEdit && (
        <button type="button" onClick={runPreview} disabled={busy} className={cn(TAP_MD, 'rounded-lg bg-blue-600 px-4 text-sm font-medium text-white disabled:opacity-50')}>
          {busy && !preview ? 'Reading…' : 'Preview import'}
        </button>
      )}
      {message && <p role="status" className="text-sm text-gray-800">{message}</p>}
      {preview && preview.rows.length === 0 && <p className="text-sm text-gray-600">Nothing to import: the app already matches the sheet for paired rows.</p>}
      {preview && preview.rows.length > 0 && (
        <div className="space-y-4">
          {preview.rows.map((r) => (
            <div key={JSON.stringify([r.sheetRowId, r.detachmentId])} className="rounded-lg border border-gray-200 p-3">
              <h3 className="font-medium text-gray-900">
                {r.name}
                {(differs(r) || r.detachmentDetail) && <>{' '}<span className="font-normal text-gray-600">{[differs(r) ? `→ ${r.detachmentName}` : '', r.detachmentDetail ? `— ${r.detachmentDetail}` : ''].filter(Boolean).join(' ')}</span></>}
              </h3>
              {r.errors.map((e) => <p key={e} className="text-sm text-red-700">{e}</p>)}
              <ul className="mt-2 space-y-1">
                {pickUnits(r).map((u) => {
                  const k = unitKey(r.sheetRowId, r.detachmentId, u.key)
                  const shown = u.changes.filter((c) => !c.writeOnly)
                  const label = shown.map((c) => fieldDef(c.field).label).join(' + ')
                  const who = `${differs(r) ? `${r.name} → ${r.detachmentName}` : r.name}${r.detachmentDetail ? ` — ${r.detachmentDetail}` : ''}`
                  return (
                    <li key={k} className="flex flex-wrap items-center gap-2 text-sm">
                      {/* tap-ok: native checkbox — the wrapping label carries TAP_MD */}
                      <label className={cn(TAP_MD, 'flex items-center gap-2')}>
                        <input type="checkbox" disabled={!canEdit} checked={ticked.has(k)} aria-label={`${who}: ${label}`}
                          onChange={(e) => setTicked((prev) => { const n = new Set(prev); if (e.target.checked) n.add(k); else n.delete(k); return n })} />
                        <span className="font-medium">{label}</span>
                      </label>
                      <span className="text-gray-500">{u.kind === 'fill' ? 'fill' : 'change'}:</span>
                      <span className="text-gray-700">{shown.map((c) => `${show(c.appShown !== undefined ? c.appShown : c.app)} → ${show(c.sheet)}`).join(', ')}</span>
                    </li>
                  )
                })}
              </ul>
            </div>
          ))}
          {canEdit && (
            <button type="button" onClick={apply} disabled={busy || ticked.size === 0 || total === 0} className={cn(TAP_MD, 'rounded-lg bg-green-700 px-4 text-sm font-medium text-white disabled:opacity-50')}>
              Apply {ticked.size} selected
            </button>
          )}
        </div>
      )}
    </section>
  )
}
