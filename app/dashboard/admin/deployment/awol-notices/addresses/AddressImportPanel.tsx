'use client'

// Bulk mailing-address CSV importer (AWOL PR6 Part B): upload → dry-run
// preview (4 buckets, per-field before→after diff) → commit → toast +
// await safeRefresh(). The commit action re-parses the raw CSV server-side —
// this panel keeps the raw text and sends THAT, never massaged rows.

import { useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { Upload, OctagonAlert } from 'lucide-react'
import type { ParsedAddressImport, MatchedAddressRow, AddressField } from '@/lib/awol/address-import'
import { previewAddressImport, commitAddressImport } from './actions'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { StatusChip } from '@/components/ui/status-chip'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { cn } from '@/lib/utils'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const FIELD_LABELS: Record<AddressField, string> = {
  address_street: 'Street',
  address_barangay: 'Barangay',
  address_city: 'City',
  address_postal_code: 'Postal code',
}

function DiffLine({ row }: { row: MatchedAddressRow }) {
  const entries = Object.entries(row.changes) as [AddressField, { from: string | null; to: string }][]
  if (entries.length === 0) return <span className="text-muted-foreground">no changes</span>
  return (
    <span className="space-x-2">
      {entries.map(([field, d]) => (
        <span key={field} className="inline-flex items-center gap-1 text-xs">
          <span className="font-medium text-muted-foreground">{FIELD_LABELS[field]}:</span>
          <span className="text-muted-foreground line-through">{d.from?.trim() || '—'}</span>
          <span className="text-success-fg">{d.to}</span>
        </span>
      ))}
    </span>
  )
}

export default function AddressImportPanel({ canEdit }: {
  /** Deployment edit right. Viewers keep the preview but get no Commit button. */
  canEdit: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const fileRef = useRef<HTMLInputElement>(null)
  const [csvText, setCsvText] = useState<string | null>(null)
  const [fileName, setFileName] = useState('')
  const [preview, setPreview] = useState<ParsedAddressImport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, startTransition] = useTransition()

  async function handleFile(file: File | null) {
    if (!file) return
    setError(null)
    setPreview(null)
    const text = await file.text()
    setCsvText(text)
    setFileName(file.name)
    startTransition(async () => {
      const res = await previewAddressImport(text)
      // The server answered; a preview writes and revalidates nothing, so a refresh an earlier rejected commit owed is run here.
      const owed = noteServerReached()
      if ('error' in res) { setError(res.error); if (owed) await safeRefresh(); return }
      setPreview(res.result)
      if (owed) await safeRefresh()
    })
  }

  function handleCommit() {
    if (!csvText) return
    setError(null)
    // commitAddressImport no longer revalidatePath: this handler is the one repaint. A returned
    // { error } (rate limit, gate, parse) precedes every write, so it does not repaint; per-row
    // failures come back inside { ok: true, failed } (success repaints); a rejection can follow
    // committed batches, so it repaints too.
    startTransition(async () => {
      let repaint = false
      try {
        const res = await commitAddressImport(csvText)
        // A returned result proves the server was reached; the ok path repaints below, a returned error writes nothing so only an owed refresh runs.
        const owed = noteServerReached()
        if ('error' in res) { setError(res.error); if (owed) await safeRefresh(); return }
        const parts = [`${res.applied} updated`]
        if (res.skippedNoChange) parts.push(`${res.skippedNoChange} already up to date`)
        if (res.unresolved) parts.push(`${res.unresolved} unresolved (changed since preview)`)
        if (res.failed.length) parts.push(`${res.failed.length} failed`)
        ;(res.failed.length || res.unresolved ? toast.warning : toast.success)(`Import finished: ${parts.join(', ')}.`)
        setCsvText(null)
        setFileName('')
        setPreview(null)
        if (fileRef.current) fileRef.current.value = ''
        await safeRefresh()
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'awol-addresses:commit')
        setError(actionFailureText(e, 'Import failed — check your connection and try again. Some addresses may already be updated.'))
        if (!isSignedOutRejection(e)) repaint = true
      } finally {
        if (repaint) await safeRefresh()
      }
    })
  }

  const changed = preview?.matched.filter((m) => !m.noChange) ?? []

  return (
    <Panel title="Bulk import addresses">
      <p className="mb-3 text-sm text-muted-foreground">
        Upload a CSV (use the template or a re-edited export). Rows match by guard code, falling back
        to full name. Blank cells leave the current value unchanged — importing never clears a field.
      </p>

      <div className="flex items-center gap-3">
        <label
          className={cn(
            TAP_MD,
            'inline-flex h-9 items-center gap-1.5 rounded-md border border-input bg-background px-3 text-sm font-medium shadow-xs',
            busy ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:bg-accent hover:text-accent-foreground',
          )}
        >
          <Upload className="h-4 w-4" />
          {fileName || 'Choose CSV file…'}
          {/* tap-ok: visually hidden (className="hidden") — the wrapping <label>
              above is the real 44px target and forwards the tap to this input. */}
          <input
            ref={fileRef}
            type="file"
            accept=".csv,text/csv"
            className="hidden"
            disabled={busy}
            onChange={(e) => handleFile(e.target.files?.[0] ?? null)}
          />
        </label>
        {busy && <span role="status" aria-live="polite" className="text-sm text-muted-foreground">Working…</span>}
      </div>

      {error && (
        <Alert variant="destructive" className="mt-3">
          <OctagonAlert aria-hidden="true" />
          <AlertDescription className="min-w-0 break-words text-danger-fg">{error}</AlertDescription>
        </Alert>
      )}

      {preview && (
        <div className="mt-4 space-y-4">
          {/* Matched with changes */}
          <div>
            <h3 className="mb-1 text-sm font-semibold text-foreground">
              Will update {changed.length} guard{changed.length === 1 ? '' : 's'}
            </h3>
            {changed.length > 0 && (
              <ul className="max-h-72 divide-y overflow-y-auto rounded-md border">
                {changed.map((m) => (
                  <li key={m.employeeId} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
                    <span className="font-medium text-foreground">{m.fullName}</span>
                    <span className="text-xs text-muted-foreground">{m.guardCode}</span>
                    {m.matchedBy === 'full_name' && (
                      <StatusChip tone="neutral">matched by name</StatusChip>
                    )}
                    {m.duplicate && (
                      <StatusChip tone="warning">duplicate — using last occurrence</StatusChip>
                    )}
                    {m.stillNotMailable && (
                      <StatusChip tone="warning">still not mailable after import</StatusChip>
                    )}
                    <div className="w-full"><DiffLine row={m} /></div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* No-change / problem buckets */}
          {preview.matched.some((m) => m.noChange) && (
            <p className="text-sm text-muted-foreground">
              {preview.matched.filter((m) => m.noChange).length} matched row(s) already have these exact values — skipped.
            </p>
          )}
          {preview.unmatched.length > 0 && (
            <div className="text-sm">
              <span className="font-medium text-danger-fg">{preview.unmatched.length} unmatched</span>
              <span className="text-muted-foreground"> (no guard found — fix in the file): </span>
              <span className="text-foreground">{preview.unmatched.map((u) => u.key).join(', ')}</span>
            </div>
          )}
          {preview.ambiguous.length > 0 && (
            <div className="text-sm">
              <span className="font-medium text-warning-fg">{preview.ambiguous.length} ambiguous</span>
              <span className="text-muted-foreground"> (name matches several guards — add their guard code): </span>
              <span className="text-foreground">{preview.ambiguous.map((a) => `${a.key} (${a.count})`).join(', ')}</span>
            </div>
          )}
          {preview.invalid.length > 0 && (
            <div className="text-sm">
              <span className="font-medium text-danger-fg">{preview.invalid.length} invalid</span>
              <span className="text-muted-foreground">: </span>
              <span className="text-foreground">{preview.invalid.map((i) => `${i.key} — ${i.error}`).join('; ')}</span>
            </div>
          )}

          {canEdit && (
            <Button type="button" onClick={handleCommit} disabled={busy || changed.length === 0} className={TAP_MD}>
              Commit {changed.length} change{changed.length === 1 ? '' : 's'}
            </Button>
          )}
        </div>
      )}
    </Panel>
  )
}
