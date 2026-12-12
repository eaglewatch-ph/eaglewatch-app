'use client'

import { useState, useTransition } from 'react'
import type { IdofImportPlan, ParseWarning } from '@/lib/idof-import/types'
import { buildDisagreeCsv } from '@/lib/idof-import/disagree-csv'
import { commitIdofImport, parseIdofImport } from './actions'
import BucketSection from './BucketSection'
import UnmatchedSites from './UnmatchedSites'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { TAP_MD } from '@/lib/ui/tap-target'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import type { ManagedOption, OptionListPerms } from '@/lib/option-lists/types'
import { actionFailureText, loadFailedText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isNextRedirect } from '@/lib/offline/queue-handlers'

type IdofImportClientProps = {
  cityOptions: ManagedOption[]
  cityPerms: OptionListPerms
  cityDegraded: boolean
}

type Phase =
  | { step: 'upload' }
  | { step: 'preview'; runId: string; plan: IdofImportPlan; warnings: ParseWarning[] }
  | { step: 'done'; created: number; enriched: number }

const idofEditHref = (detachmentId: string, entryId: string) =>
  `/dashboard/admin/clients/detachments/${detachmentId}/idofs/${entryId}`
const idofNewHref = (detachmentId: string) =>
  `/dashboard/admin/clients/detachments/${detachmentId}/idofs/new`

export default function IdofImportClient({ cityOptions, cityPerms, cityDegraded }: IdofImportClientProps) {
  const [phase, setPhase] = useState<Phase>({ step: 'upload' })
  const [error, setError] = useState<string | null>(null)
  const [confirmChecked, setConfirmChecked] = useState(false)
  const [pending, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()

  function onUpload(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const fd = new FormData(e.currentTarget)
    setError(null)
    startTransition(async () => {
      try {
        const res = await parseIdofImport(fd)
        if (noteServerReached()) void safeRefresh() // a read: only a refresh an earlier rejected call owed
        if ('error' in res) setError(res.error)
        else setPhase({ step: 'preview', runId: res.runId, plan: res.plan, warnings: res.warnings })
      } catch (e) {
        // A read (the preview writes nothing): no refresh, read-failure wording (the signed-out note for a signed-out rejection).
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'idof-import:parse')
        setError(actionFailureText(e, loadFailedText('the preview')))
      }
    })
  }

  function onCommit(runId: string, plan: IdofImportPlan) {
    const creates = plan.backfill.length + plan.incomplete.length
    const enrichments = plan.enrich.filter((e) => e.fields.length > 0).length
    setError(null)
    // commitIdofImport no longer revalidatePath: this handler is the one repaint. A returned
    // { error } is a partial apply (batches stop at the first error and the run is marked
    // failed) or a stale-plan conflict, and a rejection can follow any amount of commit, so
    // every non-success path repaints once too (the Import-runs panel shows the new run). Every repaint goes
    // through the reachability probe (a bare refresh that fails hard-reloads the page and drops the message).
    startTransition(async () => {
      let repaint = false
      let rejected = false
      try {
        const res = await commitIdofImport({ runId, expected: { creates, enrichments } })
        // The server answered: every returned result repaints below, so a refresh owed by an earlier
        // rejected commit is covered; this only drops the connection-lost toast.
        noteServerReached()
        if ('error' in res) {
          setError(res.error)
          if (res.planChanged && res.plan) {
            setPhase({ step: 'preview', runId, plan: res.plan, warnings: [] })
            setConfirmChecked(false)
          }
          repaint = true
          return
        }
        setPhase({ step: 'done', created: res.created, enriched: res.enriched })
        repaint = true
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'idof-import:commit')
        setError(actionFailureText(e, 'Import failed — check your connection and try again. Some rows may already be applied.'))
        rejected = !isSignedOutRejection(e)
      } finally {
        // Awaited inside the transition so the Commit lock holds until the refresh is decided.
        if (repaint || rejected) await safeRefresh()
      }
    })
  }

  if (phase.step === 'upload') {
    return (
      <form onSubmit={onUpload} className="rounded-lg border bg-white p-4 space-y-3">
        <div className="text-sm font-medium">Upload the History-tab CSV export</div>
        <p className="text-xs text-gray-500">
          Google Sheets → IDOF History tab → File → Download → CSV. The preview writes nothing.
        </p>
        <input type="file" name="file" accept=".csv,text/csv" required className={cn(TAP_MD, 'block text-sm')} />
        <button
          type="submit"
          disabled={pending}
          className={cn(TAP_MD, 'rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50')}
        >
          {pending ? 'Parsing…' : 'Parse & preview'}
        </button>
        {error && <p className="text-sm text-red-600">{error}</p>}
      </form>
    )
  }

  if (phase.step === 'done') {
    return (
      <div className="rounded-lg border border-green-200 bg-green-50 p-4 text-sm">
        <div className="font-medium text-green-800">Import committed</div>
        <p className="mt-1 text-green-700">
          Created {phase.created} historical entries and enriched {phase.enriched} existing entries.
          Undo is available per-run in the list below.
        </p>
        <button
          type="button"
          onClick={() => { setPhase({ step: 'upload' }); setConfirmChecked(false) }}
          className={cn(TAP_MD, 'mt-2 rounded-md border px-3 py-1.5 text-sm')}
        >
          Import another file
        </button>
      </div>
    )
  }

  const { runId, plan, warnings } = phase
  const creates = plan.backfill.length + plan.incomplete.length
  const enrichments = plan.enrich.filter((e) => e.fields.length > 0).length
  const bucketedItems =
    plan.backfill.length + plan.incomplete.length + plan.enrich.length + plan.disagree.length +
    plan.skipped.length + plan.unmatched.reduce((s, u) => s + u.itemCount, 0)

  function downloadDisagreeCsv() {
    const blob = new Blob([buildDisagreeCsv(plan.disagree)], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'idof-import-disagreements.csv'
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="space-y-4">
      <div className="rounded-lg border bg-white p-4 text-sm">
        <div className="font-medium">Preview — nothing written yet</div>
        <p className="mt-1 text-gray-600">
          {plan.totals.csvRows} sheet rows → {plan.totals.lineItems} per-shift line items, all accounted
          for across the buckets below ({bucketedItems} bucketed).
        </p>
        {warnings.length > 0 && (
          <p className="mt-1 text-amber-700">{warnings.length} parse warning(s): {warnings.map((w) => `line ${w.line}: ${w.reason}`).join(' · ')}</p>
        )}
      </div>

      <BucketSection
        title={`① Backfill — create as historical (${plan.backfill.length})`}
        tone="green"
        columns={['Line', 'Site', 'Type', 'Shift', 'Start', 'End', 'Heads (mon..sun)']}
        rows={plan.backfill.map((b) => ({
          key: b.item.rowRef,
          cells: [
            String(b.item.line), b.detachmentName,
            `${b.item.requestType} / ${b.item.postType}`, b.item.shift,
            b.startDate, b.syntheticEndDate ? `${b.endDate} (synthetic cap — hidden in UI)` : b.endDate,
            Object.values(b.item.counts).join('/'),
          ],
        }))}
      />
      <BucketSection
        title={`④ Incomplete — import & flag ⚠ (${plan.incomplete.length})`}
        tone="amber"
        columns={['Line', 'Site', 'Start', 'Missing data']}
        rows={plan.incomplete.map((b) => ({
          key: b.item.rowRef,
          cells: [String(b.item.line), b.detachmentName, b.startDate, b.flagReason ?? ''],
        }))}
      />
      <BucketSection
        title={`② Matched in agreement — paper-trail enrichment, empty fields only (${enrichments} of ${plan.enrich.length} have something to fill)`}
        tone="blue"
        columns={['Line', 'Site', 'Entry', 'Fields to fill']}
        rows={plan.enrich.map((e) => ({
          key: e.item.rowRef,
          href: idofEditHref(e.detachmentId, e.entryId),
          cells: [
            String(e.item.line), e.detachmentName, e.entryId.slice(0, 8),
            e.fields.length > 0 ? e.fields.join(', ') : 'already complete — no write',
          ],
        }))}
      />
      <BucketSection
        title={`③ Disagreements — report only, fix manually (${plan.disagree.length})`}
        tone="red"
        columns={['Line', 'Site', 'Kind', 'Sheet vs app']}
        rows={plan.disagree.map((d) => ({
          key: d.item.rowRef,
          href: d.entryId ? idofEditHref(d.detachmentId, d.entryId) : idofNewHref(d.detachmentId),
          cells: [
            String(d.item.line), d.detachmentName, d.kind.replace(/_/g, ' '),
            d.diffs.map((x) => `${x.field}: ${x.sheet} ⇄ ${x.app}`).join(' · '),
          ],
        }))}
      />
      {plan.disagree.length > 0 && (
        <div className="-mt-2 flex justify-end">
          <button type="button" onClick={downloadDisagreeCsv} className={cn(TAP_MD, 'text-xs text-blue-700 underline')}>
            Download disagreements CSV ({plan.disagree.length} rows) — durable worklist
          </button>
        </div>
      )}
      <UnmatchedSites
        runId={runId}
        items={plan.unmatched}
        cityOptions={cityOptions}
        cityPerms={cityPerms}
        cityDegraded={cityDegraded}
        onReplanned={(p) => { setPhase({ step: 'preview', runId, plan: p, warnings }); setConfirmChecked(false) }}
      />
      <BucketSection
        title={`⑥ Already imported — skipped (${plan.skipped.length})`}
        tone="gray"
        columns={['Line', 'Site', 'Existing entry']}
        rows={plan.skipped.map((s) => ({ key: s.rowRef, cells: [String(s.line), s.site, s.entryId.slice(0, 8)] }))}
      />

      <div className="rounded-lg border bg-white p-4 space-y-3">
        <label className={cn(TAP_MD, 'flex items-start gap-2 text-sm')}>
          {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
          <input
            type="checkbox"
            checked={confirmChecked}
            onChange={(e) => setConfirmChecked(e.target.checked)}
            className="mt-0.5"
          />
          <span>
            I reviewed the buckets — create <b>{creates}</b> historical entries and enrich{' '}
            <b>{enrichments}</b> existing entries. Disagreements and unmatched sites are not written.
          </span>
        </label>
        <div className="flex gap-2">
          <button
            type="button"
            disabled={!confirmChecked || pending}
            onClick={() => onCommit(runId, plan)}
            className={cn(TAP_MD, 'rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50')}
          >
            {pending ? 'Committing…' : `Commit ${creates + enrichments} writes`}
          </button>
          <button
            type="button"
            onClick={() => { setPhase({ step: 'upload' }); setConfirmChecked(false); setError(null) }}
            className={cn(TAP_MD, 'rounded-md border px-3 py-1.5 text-sm')}
          >
            Discard preview
          </button>
        </div>
        {error && <p className="text-sm text-red-600">{error}</p>}
      </div>
    </div>
  )
}
