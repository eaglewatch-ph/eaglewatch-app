// app/dashboard/admin/human-resources/experience/backfill/ImportPanel.tsx
'use client'

// Paste/upload → preview (server classifies) → confirm → per-row results.
// Only 'ready' rows are sent to the write action, which re-validates
// everything server-side anyway. Client chunks >500-row files sequentially.
import { useRef, useState, useTransition } from 'react'
import { CircleCheck, OctagonAlert, TriangleAlert, Upload } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Panel } from '@/components/ui/panel'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { parsePriorEmploymentCsv, type ImportCsvRow, type ImportCsvError } from '@/lib/experience/import-csv'
import {
  previewPriorEmploymentImport, bulkDatePriorEmployments,
  type ImportPreviewRow, type ImportResultRow,
} from './actions'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const BATCH = 500
const VERDICT_LABEL: Record<ImportPreviewRow['verdict'], string> = {
  ready: 'Ready', not_found: 'No matching code', already_dated: 'Already dated', rejected: 'Rejected',
}

const VERDICT_TONE: Record<ImportPreviewRow['verdict'], StatusTone> = {
  ready: 'success', not_found: 'neutral', already_dated: 'neutral', rejected: 'danger',
}

export function ImportPanel() {
  const safeRefresh = useSafeRefresh()
  const fileRef = useRef<HTMLInputElement>(null)
  const [text, setText] = useState('')
  const [parseErrors, setParseErrors] = useState<ImportCsvError[]>([])
  const [preview, setPreview] = useState<ImportPreviewRow[] | null>(null)
  const [results, setResults] = useState<ImportResultRow[] | null>(null)
  // Total rows the current import attempt set out to write — distinct from
  // results.length, which after a mid-loop chunk failure only covers the
  // chunks that completed. Without this the success box can read "Imported
  // 500 of 500" while 1,000 more rows were never attempted.
  const [attempted, setAttempted] = useState<number | null>(null)
  // True when a batch REJECTED (network drop, deploy invalidated the action id):
  // unlike a returned error, the batch's outcome is unknown, so the summary must
  // not claim the remaining rows "were not attempted".
  const [interrupted, setInterrupted] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  const runPreview = (raw: string) => {
    setError(null); setResults(null); setPreview(null); setAttempted(null); setInterrupted(false)
    const parsed = parsePriorEmploymentCsv(raw)
    setParseErrors(parsed.errors)
    if (parsed.rows.length === 0) return
    startTransition(async () => {
      try {
        const res = await previewPriorEmploymentImport(parsed.rows)
        // A read revalidates nothing: a refresh an earlier interrupted import owed runs now.
        if (noteServerReached()) void safeRefresh()
        if (!res.ok) { setError(res.error); return }
        setPreview(res.preview)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'prior-employment-import:preview')
        setError(actionFailureText(e, 'Preview failed — check your connection and try again.'))
        // Inside the transition: the probe decides before the panel unlocks.
        if (!isSignedOutRejection(e)) await safeRefresh({ startTransition })
      }
    })
  }

  const runImport = () => {
    if (!preview) return
    const ready: ImportCsvRow[] = preview
      .filter(p => p.verdict === 'ready')
      .map(p => ({ line: p.line, code: p.code, start: p.start, end: p.end, exitReason: p.exitReason, note: p.note }))
    if (ready.length === 0) return
    // A kept preview (signed-out retry) skips runPreview, the other place that clears a stale error.
    setError(null)
    setAttempted(ready.length)
    startTransition(async () => {
      const all: ImportResultRow[] = []
      let interrupted = false
      let signedOut = false
      // The action doesn't revalidate, and earlier batches may already have
      // committed rows when a later one rejects — so repaint ONCE, in finally,
      // however the loop ends.
      try {
        for (let i = 0; i < ready.length; i += BATCH) {
          const res = await bulkDatePriorEmployments(ready.slice(i, i + BATCH))
          // The server answered (ok or a returned error): drop a stale connection-lost toast. The repaint in finally covers any refresh it owed.
          noteServerReached()
          if (!res.ok) { setError(res.error); break }
          all.push(...res.results)
        }
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'prior-employment-import:import')
        interrupted = true
        signedOut = isSignedOutRejection(e)
        setError(actionFailureText(e, 'The import was interrupted. Rows in the interrupted batch may or may not have been saved — re-preview the file to see exactly what is left.'))
      } finally {
        // Signed out before any batch completed: the rejected batch wrote nothing, so keep the preview (and show no "interrupted" summary)
        // — the retry the signed-out note promises is one click on Import. Earlier completed batches still show their results.
        if (!(signedOut && all.length === 0)) {
          setResults(all)
          setInterrupted(interrupted)
          setPreview(null)
        }
        // Every repaint probes first so a dropped connection cannot hard-reload the page; awaited inside the transition, so the panel stays locked
        // until the refreshed rows land.
        if (signedOut) { /* signed out: nothing was written, and a re-read would redirect to /login */ } else await safeRefresh({ startTransition })
      }
    })
  }

  const counts = preview?.reduce<Record<string, number>>((acc, p) => {
    acc[p.verdict] = (acc[p.verdict] ?? 0) + 1; return acc
  }, {})

  // A hard error mid-loop means `results` only covers the chunks that
  // completed before the break — style/word this box as partial, not success,
  // so it doesn't read as a contradiction next to the red error line above it.
  const partial = !!(results && error)

  return (
    <Panel title="Import dates">
      <div className="space-y-3">
        <p className="text-xs text-muted-foreground">
          One line per employment: <code className="font-mono">prior_code,start_date,end_date,exit_reason,note</code>{' '}
          — dates YYYY-MM-DD; exit_reason optional (resigned, dismissed, awol_permanent, deceased).
          Nothing is saved until you confirm the preview.
        </p>
        <label className="block">
          <span className="text-xs font-medium text-muted-foreground">Paste CSV rows</span>
          <Textarea
            value={text}
            onChange={e => setText(e.target.value)}
            rows={4}
            placeholder={'10304,2018-06-27,2023-12-28,dismissed,'}
            // max-h: a large pasted or uploaded file scrolls inside the box instead of pushing the preview far down the page.
            className={cn('mt-1 max-h-48 overflow-y-auto font-mono text-xs', TAP_MD)}
          />
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" disabled={pending || !text.trim()} onClick={() => runPreview(text)} className={TAP_MD}>
            Preview
          </Button>
          {/* tap-ok: visually-hidden (className=hidden) file input, never tapped directly — the visible "Upload CSV" button below triggers it via ref */}
          <input ref={fileRef} type="file" accept=".csv,text/csv" className="hidden"
            onChange={async e => {
              const f = e.target.files?.[0]
              if (!f) return
              const content = await f.text()
              setText(content)
              runPreview(content)
              e.target.value = ''
            }} />
          <Button type="button" variant="outline" disabled={pending} onClick={() => fileRef.current?.click()} className={TAP_MD}>
            <Upload className="mr-1.5 size-4" aria-hidden /> Upload CSV
          </Button>
        </div>

        {parseErrors.length > 0 && (
          <Alert className="bg-warning-bg text-warning-fg">
            <TriangleAlert aria-hidden="true" />
            <AlertDescription className="text-warning-fg">
              <p className="font-medium">{parseErrors.length} line{parseErrors.length === 1 ? '' : 's'} could not be read:</p>
              <ul className="max-h-32 space-y-0.5 overflow-y-auto">
                {parseErrors.map(e => <li key={e.line}>Line {e.line}: {e.message}</li>)}
              </ul>
            </AlertDescription>
          </Alert>
        )}
        {error && (
          <Alert variant="destructive">
            <OctagonAlert aria-hidden="true" />
            <AlertDescription className="break-words text-danger-fg">{error}</AlertDescription>
          </Alert>
        )}

        {preview && (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">
              {counts?.ready ?? 0} ready · {counts?.not_found ?? 0} no matching code ·{' '}
              {counts?.already_dated ?? 0} already dated · {counts?.rejected ?? 0} rejected
            </p>
            <div className="max-h-64 overflow-auto rounded-lg border">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-muted text-left text-muted-foreground">
                  <tr><th className="p-2">Code</th><th className="p-2">Guard</th><th className="p-2">Dates</th><th className="p-2">Result</th></tr>
                </thead>
                <tbody>
                  {preview.map(p => (
                    <tr key={p.line} className="border-t align-top">
                      <td className="p-2 font-mono">{p.code}</td>
                      <td className="p-2">{p.employeeName ?? '—'}</td>
                      <td className="p-2 tabular-nums">{p.start} – {p.end}</td>
                      <td className="p-2">
                        <StatusChip tone={VERDICT_TONE[p.verdict]}>{VERDICT_LABEL[p.verdict]}</StatusChip>
                        {p.message && <span className="ml-2 break-words">{p.message}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Button type="button" disabled={pending || !(counts?.ready)} onClick={runImport} className={TAP_MD}>
              {pending ? 'Importing…' : `Import ${counts?.ready ?? 0} ready row${(counts?.ready ?? 0) === 1 ? '' : 's'}`}
            </Button>
          </div>
        )}

        {results && (
          <Alert className={partial ? 'bg-warning-bg text-warning-fg' : 'bg-success-bg text-success-fg'}>
            {partial ? <TriangleAlert aria-hidden="true" /> : <CircleCheck aria-hidden="true" />}
            <AlertDescription className={partial ? 'text-warning-fg' : 'text-success-fg'}>
              <p className="font-medium">
                {interrupted
                  ? `Confirmed ${results.filter(r => r.ok).length} of ${attempted ?? results.length} rows before the interruption — re-preview to reconcile the rest.`
                  : partial
                  ? `Imported ${results.filter(r => r.ok).length} of ${attempted ?? results.length} rows before the error above stopped the import — the rest were not attempted. Re-preview to retry the remainder.`
                  : `Imported ${results.filter(r => r.ok).length} of ${results.length} rows.`}
              </p>
              {results.some(r => !r.ok) && (
                <ul className="max-h-32 space-y-0.5 overflow-y-auto text-danger-fg">
                  {results.filter(r => !r.ok).map(r => <li key={r.code}>{r.code}: {r.error}</li>)}
                </ul>
              )}
              <p>Each row can be undone individually from the Dated tab.</p>
            </AlertDescription>
          </Alert>
        )}
      </div>
    </Panel>
  )
}
