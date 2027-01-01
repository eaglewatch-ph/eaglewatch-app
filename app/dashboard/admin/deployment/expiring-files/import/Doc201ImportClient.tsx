'use client'

import { useState, useTransition } from 'react'
import Link from 'next/link'
import {
  parseDoc201Import,
  commitDoc201Import,
  discardDoc201Import,
  setDoc201PreviewAsOfDate,
  type Doc201PreviewResult,
  type Doc201RenewalConflictRow,
  type Doc201EarlierDateRow,
} from './actions'
import TrackerDatesKeptTable, { trackerRowKey } from '@/components/doc201/TrackerDatesKeptTable'
import {
  DOC201_OPTIONAL_COLUMN_LABELS,
  DOC201_SOURCE_LABELS,
  type Doc201BatchStats,
  type Doc201ImportSource,
  type Doc201TrackerDateKeptRow,
  type Doc201OptionalColumnKey,
  type Doc201SharedCodeGroup,
  type Doc201SharedCodeRowOutcome,
  type Doc201UnmatchedRow,
} from '@/lib/doc201/types'
import { DOC201_DOC_KEYS, DOC201_DOC_SHORT_LABELS, zeroPerTypeStats } from '@/lib/doc201/expiry'
import { employeeStatusText } from '@/lib/employees'
import { fileDateLabel } from '@/lib/doc201/pdf/format'
import type { FileDateConflict } from '@/lib/doc201/file-date-check'
import type { Doc201AsOfStaleness, Doc201InferredAsOf } from '@/lib/doc201/infer-file-date'
import { todayPHT } from '@/lib/datetime/pht'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { StatusChip } from '@/components/ui/status-chip'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import type { Doc201UnfinishedImport } from './unfinished'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

type Doc201DoneResult = {
  stats: Doc201BatchStats
  renewalConflicts: Doc201RenewalConflictRow[]
  datesMovedEarlier: Doc201EarlierDateRow[]
  /** The server could not re-check which earlier dates were really saved. */
  datesMovedEarlierUnverified?: boolean
  source: Doc201ImportSource
  sourceFilename: string
  trackerDatesKept: Doc201TrackerDateKeptRow[]
}

const EXPIRING_FILES_PATH = '/dashboard/admin/deployment/expiring-files'

const UNMATCHED_REASON_LABEL: Record<Doc201UnmatchedRow['reason'], string> = {
  no_match: 'No matching guard',
  ambiguous_name: 'Ambiguous name (multiple guards match)',
}

// Server actions are wrapped in withRateLimit, whose throttle response carries a
// friendly `message` alongside the `error` code — prefer it when present.
function errText(res: { error: string; message?: string }): string {
  return typeof res.message === 'string' && res.message ? res.message : res.error
}

// A fixed line for a rejected call (network drop, deploy) — never the exception's
// text. The save may have gone through, so the refresh below re-reads the list.
const FINISH_REJECTED = 'Finish failed — check your connection and try again. It may already have finished.'
const DISCARD_REJECTED = 'Discard failed — check your connection and try again. It may already have been discarded.'
const UPLOAD_REJECTED = maybeDoneText('Upload', 'staged')
const CONFIRM_REJECTED = maybeDoneText('Import', 'saved')
const REDATE_REJECTED = maybeDoneText('Changing the date', 'applied')

export default function Doc201ImportClient({ unfinished }: { unfinished: Doc201UnfinishedImport[] }) {
  const safeRefresh = useSafeRefresh()
  const [pending, start] = useTransition()
  // Separate from `pending` so the date control shows its own progress while
  // the diff re-runs, rather than the Confirm button flickering into "Importing…".
  const [redating, startRedate] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [preview, setPreview] = useState<Doc201PreviewResult | null>(null)
  const [done, setDone] = useState<Doc201DoneResult | null>(null)
  // Rows ticked "use the file's date" on the current preview; a new preview (re-dating included) starts with none.
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set())
  // Finishing an import that stopped halfway: own transition + per-row state so
  // the upload/Confirm controls and the other rows are not frozen by it.
  const [finishing, startFinish] = useTransition()
  const [finishingId, setFinishingId] = useState<string | null>(null)
  const [finishErrors, setFinishErrors] = useState<Record<string, string>>({})
  // Discarding a superseded import: confirm dialog target + its own transition.
  const [discarding, startDiscard] = useTransition()
  const [discardId, setDiscardId] = useState<string | null>(null)

  function onUpload(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setError(null)
    const fd = new FormData(e.currentTarget)
    start(async () => {
      try {
        const res = await parseDoc201Import(fd)
        // The server answered. Parsing writes nothing the page shows, so a refresh an earlier rejected attempt owed still runs (once).
        const owed = noteServerReached()
        if ('error' in res) {
          setError(errText(res))
          // The refusal points at the Finish / saving notice; this page was rendered
          // before the batch it names existed, so re-read the list.
          if ('unfinishedBlock' in res && res.unfinishedBlock) await safeRefresh()
          else if (owed) await safeRefresh()
        } else {
          setPreview(res.preview)
          setTicked(new Set())
          if (owed) await safeRefresh()
        }
      } catch (e) {
        // Inside a transition a rethrow would reach the error boundary. A redirect is navigating away; any other rejection may have staged the
        // batch with only the response lost: fixed text, one breadcrumb, one probed refresh so the unfinished list shows it (none when signed out).
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'doc201-import:upload')
        setError(actionFailureText(e, UPLOAD_REJECTED))
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  function onConfirm() {
    if (!preview) return
    setError(null)
    start(async () => {
      try {
        const acceptHeld = (preview.trackerDatesKept ?? [])
          .filter((r) => ticked.has(trackerRowKey(r)))
          .map((r) => ({ employeeId: r.employeeId, documentTypeId: r.documentTypeId, existing: r.existing, incoming: r.incoming }))
        const res = await commitDoc201Import({ importId: preview.importId, acceptHeld })
        // commitDoc201Import revalidates the expiring-files pages on its ok path: that is the one repaint owner (and it covers a refresh an earlier
        // rejection left owed), so an ok needs no client refresh. A returned error needs the owed refresh (or the unfinishedBlock re-read) itself.
        const owed = noteServerReached()
        if ('error' in res) {
          setError(errText(res))
          if ('unfinishedBlock' in res && res.unfinishedBlock) await safeRefresh()
          else if (owed) await safeRefresh()
        } else {
          setDone(res)
          setPreview(null)
        }
      } catch (e) {
        // As onUpload: part of the import may have been saved with only the response lost. The preview stays so the admin can retry (replays the plan).
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'doc201-import:confirm')
        setError(actionFailureText(e, CONFIRM_REJECTED))
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  // Re-runs commitDoc201Import for a batch that already has a stored plan: the
  // server replays that same plan (idempotent writes, status flip last), so a
  // click after a partial save never double-counts. A failure stays on its row
  // and the button is live again — clicking it is the retry.
  function onFinish(importId: string) {
    setFinishErrors((prev) => ({ ...prev, [importId]: '' }))
    setFinishingId(importId)
    startFinish(async () => {
      try {
        const res = await commitDoc201Import({ importId })
        // As onConfirm: the ok path is repainted by the server revalidate; a returned error needs the owed refresh (or the unfinishedBlock re-read).
        const owed = noteServerReached()
        if ('error' in res) {
          setFinishErrors((prev) => ({ ...prev, [importId]: errText(res) }))
          // Someone else's commit is saving this batch right now: re-read so the
          // row swaps its Finish button for the saving line.
          if ('unfinishedBlock' in res && res.unfinishedBlock) await safeRefresh()
          else if (owed) await safeRefresh()
        } else {
          setDone(res)
          setPreview(null)
        }
      } catch (e) {
        if (isNextRedirect(e)) return // navigating away (a rethrow inside the transition would reach the error boundary)
        addBreadcrumbLazy('action.rejected', 'doc201-import:finish')
        setFinishErrors((prev) => ({ ...prev, [importId]: actionFailureText(e, FINISH_REJECTED) }))
        if (!isSignedOutRejection(e)) await safeRefresh() // inside the transition: the row stays locked until the refresh is decided
      } finally {
        setFinishingId(null)
      }
    })
  }

  // Drops a stuck import a newer one has overtaken (the server re-checks that).
  // The row leaves the list on the refresh; a failure stays on its row.
  function onDiscard(importId: string) {
    setFinishErrors((prev) => ({ ...prev, [importId]: '' }))
    startDiscard(async () => {
      try {
        const res = await discardDoc201Import({ importId })
        // The ok path repaints below; a returned error needs the owed refresh itself.
        const owed = noteServerReached()
        if ('error' in res) {
          setFinishErrors((prev) => ({ ...prev, [importId]: errText(res) }))
          if (owed) await safeRefresh()
        } else await safeRefresh() // discardDoc201Import revalidates nothing: this is the one repaint
      } catch (e) {
        if (isNextRedirect(e)) return // navigating away (a rethrow inside the transition would reach the error boundary)
        addBreadcrumbLazy('action.rejected', 'doc201-import:discard')
        setFinishErrors((prev) => ({ ...prev, [importId]: actionFailureText(e, DISCARD_REJECTED) }))
        if (!isSignedOutRejection(e)) await safeRefresh() // inside the transition: the dialog stays locked until the refresh is decided
      } finally {
        setDiscardId(null)
      }
    })
  }

  function onCancel() {
    setPreview(null)
    setError(null)
  }

  // Re-dating re-runs the whole diff server-side against the same staged rows,
  // so the reply replaces the preview wholesale — every tile it shows is
  // measured as of the new date.
  function onSetAsOfDate(fileDate: string) {
    if (!preview) return
    setError(null)
    startRedate(async () => {
      try {
        const res = await setDoc201PreviewAsOfDate({ importId: preview.importId, fileDate })
        // The server answered; re-dating revalidates nothing, so a refresh an earlier rejected attempt owed runs now.
        const owed = noteServerReached()
        if ('error' in res) setError(errText(res))
        else {
          setPreview(res.preview)
          setTicked(new Set())
        }
        if (owed) await safeRefresh()
      } catch (e) {
        // As onUpload: fixed text, one breadcrumb, one probed refresh (none when signed out); the current preview stays.
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'doc201-import:set-as-of-date')
        setError(actionFailureText(e, REDATE_REJECTED))
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  if (done) return <DoneView {...done} />
  // Above the upload form and above an open preview: a stuck import is the first
  // thing to deal with, and confirming a new preview is refused while one exists.
  const notice = (
    <UnfinishedImportsNotice
      items={unfinished}
      busy={finishing}
      busyId={finishingId}
      errors={finishErrors}
      onFinish={onFinish}
      discardId={discardId}
      discarding={discarding}
      onAskDiscard={setDiscardId}
      onDiscard={onDiscard}
    />
  )
  function onToggleHeld(key: string) {
    setTicked((prev) => {
      const next = new Set(prev)
      if (!next.delete(key)) next.add(key)
      return next
    })
  }
  if (preview) {
    return (
      <div className="space-y-4">
        {notice}
        <PreviewView
          preview={preview}
          pending={pending}
          redating={redating}
          error={error}
          onConfirm={onConfirm}
          onCancel={onCancel}
          onSetAsOfDate={onSetAsOfDate}
          ticked={ticked}
          onToggleHeld={onToggleHeld}
        />
      </div>
    )
  }
  return (
    <div className="space-y-4">
      {notice}
      <UploadView pending={pending} error={error} onUpload={onUpload} />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Unfinished imports
// ---------------------------------------------------------------------------

function UnfinishedImportsNotice({
  items,
  busy,
  busyId,
  errors,
  onFinish,
  discardId,
  discarding,
  onAskDiscard,
  onDiscard,
}: {
  items: Doc201UnfinishedImport[]
  busy: boolean
  busyId: string | null
  errors: Record<string, string>
  onFinish: (importId: string) => void
  discardId: string | null
  discarding: boolean
  onAskDiscard: (importId: string | null) => void
  onDiscard: (importId: string) => void
}) {
  if (items.length === 0) return null
  const stateOf = (it: Doc201UnfinishedImport) => it.state ?? 'stopped'
  const anyStopped = items.some((it) => stateOf(it) === 'stopped')
  const anySuperseded = items.some((it) => stateOf(it) === 'superseded')
  const discardTarget = items.find((it) => it.importId === discardId) ?? null
  return (
    <div className="space-y-3 rounded-lg border border-amber-200 bg-amber-50 p-4" role="region" aria-label="Unfinished imports">
      <div>
        <h2 className="text-sm font-semibold text-amber-900">
          {anyStopped || anySuperseded ? 'An import didn\u2019t finish' : 'An import is still saving'}
        </h2>
        {anyStopped && (
          <p className="mt-1 text-xs text-amber-800">
            Part of it may already be saved. Finishing replays the saved changes; anything changed since then is left as it is, and nothing is counted twice.
          </p>
        )}
      </div>
      <ul className="space-y-3">
        {items.map((it) => {
          const state = stateOf(it)
          return (
            <li key={it.importId} className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm text-amber-900">
                  <span className="font-medium">{it.sourceFilename}</span>
                  {it.fileDate ? <> · as of {fileDateLabel(it.fileDate)}</> : null}
                  {' · started '}
                  <PhtDateTime value={it.startedAt} preset="medium" />
                  {/* The age of the SAME start time shown here; a saving row is running now, so it has none. */}
                  {state !== 'saving' && it.ageLabel ? ` · ${it.ageLabel}` : null}
                  {' · '}
                  {/* A first attempt still diffing has no plan yet, so no counts. */}
                  {state === 'saving' && it.recordsCreated === 0 && it.recordsUpdated === 0
                    ? 'still preparing'
                    : <>{it.recordsCreated} to create, {it.recordsUpdated} to update</>}
                </p>
                {state === 'stopped' && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onFinish(it.importId)}
                    className={cn(TAP_MD, 'rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50')}
                  >
                    {busy && busyId === it.importId ? 'Finishing…' : 'Finish import'}
                  </button>
                )}
                {state === 'superseded' && (
                  <button
                    type="button"
                    disabled={discarding}
                    onClick={() => onAskDiscard(it.importId)}
                    className={cn(TAP_MD, 'rounded-md border border-amber-300 bg-white px-4 py-2 text-sm font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50')}
                  >
                    Discard
                  </button>
                )}
              </div>
              {state === 'saving' && (
                <p className="text-sm text-amber-800">
                  Still saving — started{' '}
                  {it.savingSince ? <PhtDateTime value={it.savingSince} preset="medium" /> : 'a moment ago'}
                  . Reload in a few minutes.
                </p>
              )}
              {state === 'superseded' && (
                <p className="text-sm text-amber-800">
                  A newer import ({it.supersededBy?.sourceFilename ?? 'the 201 list'}
                  {it.supersededBy?.fileDate ? <>, as of {fileDateLabel(it.supersededBy.fileDate)}</> : null})
                  {' '}was saved after this one stopped, so this one is out of date.
                </p>
              )}
              {errors[it.importId] && (
                <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{errors[it.importId]}</p>
              )}
            </li>
          )
        })}
      </ul>
      <ConfirmActionDialog
        open={discardTarget !== null}
        onOpenChange={(o) => { if (!o) onAskDiscard(null) }}
        title="Discard this out-of-date import?"
        description={`${discardTarget?.sourceFilename ?? 'This import'} will not be finished. A newer import has already been saved, so finishing it would put older dates back. Anything it already saved stays as it is. This cannot be undone.`}
        confirmLabel="Discard"
        pendingLabel="Discarding…"
        pending={discarding}
        onConfirm={() => { if (discardTarget) onDiscard(discardTarget.importId) }}
      />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------

function UploadView({
  pending,
  error,
  onUpload,
}: {
  pending: boolean
  error: string | null
  onUpload: (e: React.FormEvent<HTMLFormElement>) => void
}) {
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold text-gray-900">Import 201 list</h1>
        <p className="text-sm text-gray-500">
          Upload the guard masterlist 201-expiration workbook (.xls/.xlsx). You&apos;ll see a preview of every
          change before anything is saved.
        </p>
      </div>

      {error && (
        <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>
      )}

      <form onSubmit={onUpload} className="max-w-lg space-y-4 rounded-lg border border-gray-200 bg-white p-4">
        <fieldset className="space-y-1">
          <legend className="text-sm font-medium text-foreground">Where is this file from?</legend>
          <label className={cn(TAP_MD, 'flex items-center gap-2 text-sm text-foreground')}>
            {/* tap-ok: the wrapping label is the 44px target */}
            <input type="radio" name="source" value="old_system" required className="h-4 w-4 shrink-0" />
            {DOC201_SOURCE_LABELS.old_system} (201 expiration list)
          </label>
          <label className={cn(TAP_MD, 'flex items-center gap-2 text-sm text-foreground')}>
            {/* tap-ok: the wrapping label is the 44px target */}
            <input type="radio" name="source" value="tracker_sheet" required className="h-4 w-4 shrink-0" aria-describedby="doc201-tracker-hint" />
            {DOC201_SOURCE_LABELS.tracker_sheet}
          </label>
          <p id="doc201-tracker-hint" className="pl-6 text-xs text-muted-foreground">
            Its dates will be protected from old-system files. The file must use the same column layout as the 201 list.
          </p>
        </fieldset>
        <label className="block text-sm font-medium text-gray-700">
          File
          <input
            type="file"
            name="file"
            accept=".xls,.xlsx"
            required
            className={cn(TAP_MD, 'mt-1 block w-full text-sm')}
          />
          <span className="mt-1 block text-xs text-gray-500">
            Neuro-Psych, Drug Test, NBI, Barangay Clearance, Police Clearance, APE and Chest PA expiry
            dates, one row per guard. The Security Licence column is picked up too.
          </span>
        </label>
        <button
          type="submit"
          disabled={pending}
          className={cn(TAP_MD, 'rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50')}
        >
          {pending ? 'Reading…' : 'Preview import'}
        </button>
      </form>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

type StatTile = { label: string; value: number | string; tone?: 'muted' | 'good' | 'warn' | 'bad'; note?: string }

/** The file had no Security Licence column, so the licence step did not run. A
 *  bare 0 there reads as "nothing to write"; the truth is "not looked at". */
function lescAbsent(stats: Doc201BatchStats): boolean {
  return (stats.absentOptionalColumns ?? []).includes('lesc')
}

/** Total security-licence writes (new + changed). Batches committed before the
 *  licence counters were split from recordsCreated carry neither key. */
function licenceTotal(stats: Doc201BatchStats): number {
  return (stats.licensesCreated ?? 0) + (stats.licensesUpdated ?? 0)
}

function statTiles(stats: Doc201BatchStats, view: 'preview' | 'done'): StatTile[] {
  const lescSkipped = lescAbsent(stats)
  return [
    { label: 'Rows read', value: stats.rowsRead },
    { label: 'Matched by code', value: stats.matchedByCode, tone: 'good' },
    { label: 'Matched by name', value: stats.matchedByName, tone: 'good' },
    { label: 'Skipped (terminated)', value: stats.skippedTerminal, tone: 'muted' },
    { label: 'Unmatched', value: stats.unmatched, tone: stats.unmatched > 0 ? 'warn' : 'muted' },
    { label: 'Records to create', value: stats.recordsCreated, tone: 'good' },
    { label: 'Records to update', value: stats.recordsUpdated },
    // Separate channel — see the footnote under the grid. Older batches
    // (imported before the counters were split) have no licence keys at all,
    // so fall back to 0 rather than rendering "undefined".
    lescSkipped
      ? { label: 'Licences to write', value: 'Skipped', tone: 'muted', note: 'Not in this file' }
      : { label: 'Licences to write', value: stats.licensesCreated ?? 0, tone: 'good' },
    lescSkipped
      ? { label: 'Licences to update', value: 'Skipped', tone: 'muted', note: 'Not in this file' }
      : { label: 'Licences to update', value: stats.licensesUpdated ?? 0 },
    { label: 'Renewed', value: stats.renewed, tone: 'good' },
    { label: 'Newly expired', value: stats.newlyExpired, tone: stats.newlyExpired > 0 ? 'bad' : 'muted' },
    { label: 'Went blank', value: stats.wentBlank, tone: 'muted' },
    // Counted only at commit; the preview's saved 0 is a placeholder.
    ...(view === 'preview'
      ? []
      : [
          stats.totalExpiredActiveScope === null
            ? { label: 'Total expired (active scope)', value: 'Not available', tone: 'muted' as const, note: 'The count could not be read' }
            : { label: 'Total expired (active scope)', value: stats.totalExpiredActiveScope, tone: 'muted' as const },
        ]),
    { label: 'Renewal conflicts', value: stats.renewalConflicts, tone: stats.renewalConflicts > 0 ? 'warn' : 'muted' },
    // Optional keys: batches committed before these existed never counted them.
    { label: 'Tracker sheet dates kept', value: stats.trackerDatesKept ?? 0, tone: (stats.trackerDatesKept ?? 0) > 0 ? 'warn' : 'muted' },
    { label: 'Dates moved earlier', value: stats.datesMovedEarlier ?? 0, tone: (stats.datesMovedEarlier ?? 0) > 0 ? 'warn' : 'muted' },
  ]
}

const TONE_CLASS: Record<NonNullable<StatTile['tone']>, string> = {
  muted: 'text-gray-900',
  good: 'text-emerald-700',
  warn: 'text-amber-700',
  bad: 'text-red-700',
}

function StatGrid({ stats, view }: { stats: Doc201BatchStats; view: 'preview' | 'done' }) {
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
        {statTiles(stats, view).map((t) => (
          <div key={t.label} className="rounded-lg border border-gray-200 bg-white p-3">
            <div className={`${typeof t.value === 'string' ? 'text-lg' : 'text-2xl'} font-semibold ${TONE_CLASS[t.tone ?? 'muted']}`}>{t.value}</div>
            <div className="text-xs text-gray-500">{t.label}</div>
            {t.note && <div className="text-xs text-gray-400">{t.note}</div>}
          </div>
        ))}
      </div>
      {/* The licence column writes to a field on the guard's employee record,
          NOT to the document register — so its counts are deliberately kept out
          of Records to create/update. Stated here because the two were folded
          together until 2026-08, which made one import read ~10x its true
          record count and cost a reconciliation to explain. */}
      <p className="text-xs text-gray-500">
        <span className="font-medium text-gray-600">Records</span> are rows in the 201 document register
        (Neuro-Psych, Drug Test, NBI, Barangay, Police, APE, Chest PA).{' '}
        <span className="font-medium text-gray-600">Licences</span> are the Security Licence (LESC) expiry,
        stored on the guard&apos;s employee record — counted separately, not part of the record totals.
      </p>
    </div>
  )
}

// Row-level detail for spec §5: the owner needs to see WHICH guard/document
// to reconcile with HR, not just a count. Same collapsible-table pattern as
// UnmatchedRowsTable, opened by default since a conflict means a write was
// skipped (higher-signal than an unmatched row).
function RenewalConflictsTable({ rows }: { rows: Doc201RenewalConflictRow[] }) {
  if (rows.length === 0) return null
  return (
    <details className="rounded-lg border border-amber-200 bg-amber-50" open>
      <summary className="flex cursor-pointer items-center justify-between px-3 py-2.5 text-sm font-medium text-gray-900 select-none">
        <span>Renewal conflicts — approved date kept</span>
        <span className="rounded-full border border-amber-300 bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
          {rows.length}
        </span>
      </summary>
      <p className="border-t border-amber-200 px-3 py-2 text-xs text-amber-800">
        HR&apos;s file shows an older date than an admin-approved renewal for these guards. The approved date
        was kept; reconcile with HR.
      </p>
      <div className="max-h-96 overflow-auto border-t border-amber-200">
        <table className="min-w-full text-sm">
          <thead className="bg-amber-100/60 text-xs uppercase text-amber-900">
            <tr>
              <th className="px-3 py-2 text-left font-medium">Guard</th>
              <th className="px-3 py-2 text-left font-medium">Document</th>
              <th className="px-3 py-2 text-left font-medium">Approved expiry (kept)</th>
              <th className="px-3 py-2 text-left font-medium">File expiry (ignored)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-amber-100">
            {rows.map((r, i) => (
              <tr key={`${r.guardCode ?? r.guardName}-${r.docLabel}-${i}`}>
                <td className="px-3 py-1.5 text-gray-800">
                  {r.guardName}{r.guardCode ? ` (${r.guardCode})` : ''}
                </td>
                <td className="px-3 py-1.5 text-gray-600">{r.docLabel}</td>
                <td className="px-3 py-1.5 text-emerald-700">{r.existing}</td>
                <td className="px-3 py-1.5 text-gray-500 line-through">{r.incoming}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  )
}

// Warning, not a block: the file's earlier date IS saved. Same amber pattern as
// RenewalConflictsTable. The badge shows the TRUE total from the stats; the row
// list is capped server-side, so say so when it is shorter than the total.
function DatesMovedEarlierTable({ rows, total, done, unverified }: { rows: Doc201EarlierDateRow[]; total: number; done?: boolean; unverified?: boolean }) {
  if (rows.length === 0) return null
  const count = Math.max(total, rows.length)
  return (
    <details className="rounded-lg border border-amber-200 bg-amber-50" open>
      <summary className="flex cursor-pointer items-center justify-between px-3 py-2.5 text-sm font-medium text-gray-900 select-none">
        <span>{done ? 'Dates moved earlier — file date saved' : 'Dates moving earlier — file date will be saved'}</span>
        <span className="rounded-full border border-amber-300 bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
          {count}
        </span>
      </summary>
      <p className="border-t border-amber-200 px-3 py-2 text-xs text-amber-800">
        {done
          ? "HR's file had an earlier expiry than the one on record; the file's date was saved. Check these with HR."
          : "HR's file shows an earlier expiry than the one on record for these guards. Confirming saves the file's date. Check with HR first if any look wrong."}
      </p>
      {done && unverified && (
        <p className="border-t border-amber-200 px-3 py-2 text-xs text-amber-800">
          Some of these may have been left as they are because they changed after this import started.
        </p>
      )}
      {rows.length < count && (
        <p className="border-t border-amber-200 px-3 py-2 text-xs text-amber-800">
          Showing the first {rows.length} of {count}.
        </p>
      )}
      <div className="max-h-96 overflow-auto border-t border-amber-200">
        <table className="min-w-full text-sm">
          <thead className="bg-amber-100/60 text-xs uppercase text-amber-900">
            <tr>
              <th className="px-3 py-2 text-left font-medium">Guard</th>
              <th className="px-3 py-2 text-left font-medium">Document</th>
              <th className="px-3 py-2 text-left font-medium">{done ? 'Previous expiry' : 'Current expiry'}</th>
              <th className="px-3 py-2 text-left font-medium">{done ? 'File expiry (saved)' : 'File expiry (will be saved)'}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-amber-100">
            {rows.map((r, i) => (
              <tr key={`${r.guardCode ?? r.guardName}-${r.docLabel}-${i}`}>
                <td className="px-3 py-1.5 text-gray-800">
                  {r.guardName}{r.guardCode ? ` (${r.guardCode})` : ''}
                </td>
                <td className="px-3 py-1.5 text-gray-600">{r.docLabel}</td>
                <td className="px-3 py-1.5 text-gray-600">{r.existing}</td>
                <td className="px-3 py-1.5 text-amber-800">{r.incoming}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  )
}

function UnmatchedRowsTable({ rows }: { rows: Doc201UnmatchedRow[] }) {
  if (rows.length === 0) return null
  return (
    <details className="rounded-lg border border-amber-200 bg-amber-50">
      <summary className="flex cursor-pointer items-center justify-between px-3 py-2.5 text-sm font-medium text-gray-900 select-none">
        <span>Unmatched rows</span>
        <span className="rounded-full border border-amber-300 bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
          {rows.length}
        </span>
      </summary>
      <div className="max-h-96 overflow-auto border-t border-amber-200">
        <table className="min-w-full text-sm">
          <thead className="bg-amber-100/60 text-xs uppercase text-amber-900">
            <tr>
              <th className="px-3 py-2 text-left font-medium">Row</th>
              <th className="px-3 py-2 text-left font-medium">Guard code</th>
              <th className="px-3 py-2 text-left font-medium">Name</th>
              <th className="px-3 py-2 text-left font-medium">Detachment</th>
              <th className="px-3 py-2 text-left font-medium">Reason</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-amber-100">
            {rows.map((r) => (
              <tr key={r.rowIndex}>
                <td className="px-3 py-1.5 text-gray-600">{r.rowIndex}</td>
                <td className="px-3 py-1.5 text-gray-800">{r.guardCode ?? '—'}</td>
                <td className="px-3 py-1.5 text-gray-800">{r.name}</td>
                <td className="px-3 py-1.5 text-gray-600">{r.detachmentName ?? '—'}</td>
                <td className="px-3 py-1.5 text-gray-600">{UNMATCHED_REASON_LABEL[r.reason]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  )
}

const SHARED_EFFECT_LABEL: Record<Doc201SharedCodeGroup['effect'], string> = {
  applied: 'Applied',
  skipped_terminal: 'Skipped (guard is terminated)',
  unmatched: 'Not applied (no guard matches)',
  mixed: 'Each row is matched on its own',
}

// Group-level effect for a code no guard has: counts, since rows differ.
function sharedRowsSummary(outcomes: Doc201SharedCodeRowOutcome[]): string {
  const applied = outcomes.filter((o) => o.effect === 'applied' && o.used).length
  const notApplied = outcomes.length - applied
  return `Matched by name, row by row: ${applied} applied, ${notApplied} not applied`
}

// One row of a code no guard has: matched by name, so it can land on any guard.
function sharedRowOutcomeText(o: Doc201SharedCodeRowOutcome): string {
  if (o.effect === 'unmatched') return `not applied (${UNMATCHED_REASON_LABEL[o.reason ?? 'no_match']})`
  if (o.effect === 'skipped_terminal') return `skipped (${o.guardName ?? 'guard'} is terminated)`
  if (o.used) return `applied to ${o.guardName ?? 'a guard'}`
  return `matches ${o.guardName ?? 'a guard'}, but row #${o.supersededByRowIndex} is applied instead`
}

// HR's export reuses old guard codes. When the app knows the code the import
// applies the LAST row under it; when it does not, every row is matched by name
// on its own and gets its own outcome. Warning only — matching is unchanged — but when the last row is
// another person's, an active guard gets that person's dates, so the callout is
// loud and sits outside the collapsible. `done` flips the tense after commit.
function SharedCodesTable({ stats, done = false }: { stats: Doc201BatchStats; done?: boolean }) {
  const groups = stats.sharedCodes?.groups ?? []
  if (groups.length === 0) return null
  const repeats = stats.sharedCodes?.identicalRepeats ?? 0
  const damaging = groups.filter((g) => g.effect === 'applied' && !g.usedRowMatchesApp).length
  const guards = `${damaging} active guard${damaging === 1 ? '' : 's'}`
  return (
    <div className="space-y-2">
      {damaging > 0 && (
        <p role="alert" className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm font-medium text-red-800">
          {done
            ? `${guards} received dates from a different person’s row. Check the guards marked below.`
            : `${guards} will receive dates from a different person’s row. Cancel and fix the file with HR before confirming.`}
        </p>
      )}
      <details className="rounded-lg border border-amber-200 bg-amber-50" open={damaging > 0}>
        <summary className="flex cursor-pointer items-center justify-between px-3 py-2.5 text-sm font-medium text-gray-900 select-none">
          <span>Guard codes shared by different people ({groups.length})</span>
          <span className="rounded-full border border-amber-300 bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
            {groups.length}
          </span>
        </summary>
        <p className="border-t border-amber-200 px-3 py-2 text-xs text-amber-800">
          HR&apos;s file lists more than one person under these codes. When the app has the code, the import uses
          the last row for it; when no guard has it, each row is matched by name on its own (the outcome is
          listed per row). Ask HR to give each person their own code.
          {repeats > 0 && (
            <> {repeats} more row{repeats === 1 ? '' : 's'} repeat{repeats === 1 ? 's' : ''} the same person under one code, which is harmless.</>
          )}
        </p>
        <div className="max-h-96 overflow-auto border-t border-amber-200">
          <table className="min-w-full text-sm">
            <thead className="bg-amber-100/60 text-xs uppercase text-amber-900">
              <tr>
                <th className="px-3 py-2 text-left font-medium">Code</th>
                <th className="px-3 py-2 text-left font-medium">Names in file</th>
                <th className="px-3 py-2 text-left font-medium">In the app</th>
                <th className="px-3 py-2 text-left font-medium">Effect</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-amber-100">
              {groups.map((g) => {
                const bad = g.effect === 'applied' && !g.usedRowMatchesApp
                return (
                  <tr key={g.guardCode} className={bad ? 'bg-red-50' : undefined}>
                    <td className="px-3 py-1.5 align-top text-gray-800">{g.guardCode}</td>
                    <td className="px-3 py-1.5 align-top text-gray-800">
                      <ul className="space-y-0.5">
                        {g.rows.map((row) => (
                          <li key={row.rowIndex}>
                            <span className="text-gray-500">#{row.rowIndex}</span> {row.name}
                            {row.fileStatus ? <span className="text-gray-500"> ({row.fileStatus})</span> : null}
                            {g.rowOutcomes && (() => {
                              const o = g.rowOutcomes.find((x) => x.rowIndex === row.rowIndex)
                              return o ? (
                                <span className="ml-1 rounded-full border border-amber-300 bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-800">
                                  {sharedRowOutcomeText(o)}
                                </span>
                              ) : null
                            })()}
                            {!g.rowOutcomes && row.rowIndex === g.usedRowIndex && (
                              <span className="ml-1 rounded-full border border-amber-300 bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-800">
                                {g.effect === 'applied' ? 'used' : 'would be used'}
                              </span>
                            )}
                          </li>
                        ))}
                      </ul>
                      {g.usedRowOutsideGroup && (
                        <p className="mt-1 text-xs font-medium text-amber-800">
                          Used: row #{g.usedRowOutsideGroup.rowIndex}
                          {g.usedRowOutsideGroup.guardCode ? ` under code ${g.usedRowOutsideGroup.guardCode}` : ' with no code'}
                          {' '}({g.usedRowOutsideGroup.name}) — none of the rows above.
                        </p>
                      )}
                    </td>
                    <td className="px-3 py-1.5 align-top text-gray-600">
                      {g.app
                        ? `${g.app.fullName ?? '—'}${g.app.status ? ` (${g.app.status})` : ''}`
                        : 'No guard has this code'}
                    </td>
                    <td className={`px-3 py-1.5 align-top ${bad ? 'font-medium text-red-700' : 'text-gray-600'}`}>
                      {g.rowOutcomes
                        ? sharedRowsSummary(g.rowOutcomes)
                        : SHARED_EFFECT_LABEL[g.effect]}
                      {bad ? ` — row #${g.usedRowIndex} is not the app's guard` : ''}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  )
}

// A row matched a guard by code, but the file names someone else (no surname in
// common). Matching is unchanged — the dates go to the app's guard — so this is
// the admin's chance to cancel. Rows under a shared code are in the table above.
function CodeNameMismatchTable({ stats, done = false }: { stats: Doc201BatchStats; done?: boolean }) {
  const rows = stats.codeNameMismatches ?? []
  if (rows.length === 0) return null
  return (
    <details className="rounded-lg border border-amber-200 bg-amber-50" open>
      <summary className="flex cursor-pointer items-center justify-between px-3 py-2.5 text-sm font-medium text-gray-900 select-none">
        <span>Code matches a guard but the name is different ({rows.length})</span>
        <span className="rounded-full border border-amber-300 bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
          {rows.length}
        </span>
      </summary>
      <p className="border-t border-amber-200 px-3 py-2 text-xs text-amber-800">
        {done
          ? <>These rows matched a guard by code, but the file names someone else. The row was applied to the app&apos;s guard by code (a date an approved renewal already covers is kept as it is). If it is a different person, check that guard&apos;s expiry records and ask HR to fix the code.</>
          : <>These rows matched a guard by code, but the file names someone else. Confirming puts these dates on the app&apos;s guard. If it is a different person, cancel and ask HR to fix the code.</>}
      </p>
      <div className="max-h-96 overflow-auto border-t border-amber-200">
        <table className="min-w-full text-sm">
          <thead className="bg-amber-100/60 text-xs uppercase text-amber-900">
            <tr>
              <th className="px-3 py-2 text-left font-medium">Code</th>
              <th className="px-3 py-2 text-left font-medium">Name in file</th>
              <th className="px-3 py-2 text-left font-medium">In the app</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-amber-100">
            {rows.map((m) => (
              <tr key={m.rowIndex}>
                <td className="px-3 py-1.5 align-top text-gray-800">{m.guardCode}</td>
                <td className="px-3 py-1.5 align-top text-gray-800">
                  <span className="text-gray-500">#{m.rowIndex}</span> {m.fileName}
                </td>
                <td className="px-3 py-1.5 align-top text-gray-600">
                  {m.app.fullName ?? '—'}{m.app.status ? ` (${m.app.status})` : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  )
}

// HR's file says a guard left (resigned, dismissed, backed out, AWOL permanent,
// deceased) but the app still has them active. Informational only: the import
// changes no status and never blocks on this; the admin records the exit as a
// movement on the profile. The name check is a forgiving surname test, not proof of
// identity, so the table shows the app's name for the admin to confirm.
function StatusDisagreementTable({ stats, done = false }: { stats: Doc201BatchStats; done?: boolean }) {
  const rows = stats.statusDisagreements ?? []
  if (rows.length === 0) return null
  return (
    <details className="rounded-lg border border-amber-200 bg-amber-50" open>
      <summary className="flex cursor-pointer items-center justify-between px-3 py-2.5 text-sm font-medium text-foreground select-none">
        <span>HR says these guards left, but the app still has them active ({rows.length})</span>
        <StatusChip tone="warning" icon="attention">{rows.length}</StatusChip>
      </summary>
      <p className="border-t border-amber-200 px-3 py-2 text-xs text-amber-800">
        {done
          ? <>HR&apos;s file marked these guards as resigned, dismissed, backed out, AWOL (permanent) or deceased, but the app still has them active, so they keep showing on 201 and roster lists. The import did not change their status. Open each profile and record the exit as a movement, or ask HR if the file is wrong.</>
          : <>HR&apos;s file marks these guards as resigned, dismissed, backed out, AWOL (permanent) or deceased, but the app still has them active, so they keep showing on 201 and roster lists. Importing does not change their status. Open each profile and record the exit as a movement, or ask HR if the file is wrong.</>}
        {' '}Check that the name in the file and the name in the app are the same person before recording the exit: HR reuses codes.
      </p>
      <div className="max-h-96 overflow-auto border-t border-amber-200">
        <table className="min-w-full text-sm">
          <thead className="bg-amber-100/60 text-xs uppercase text-amber-900">
            <tr>
              <th className="px-3 py-2 text-left font-medium">Code</th>
              <th className="px-3 py-2 text-left font-medium">Name in file</th>
              <th className="px-3 py-2 text-left font-medium">In the app</th>
              <th className="px-3 py-2 text-left font-medium">HR says</th>
              <th className="px-3 py-2 text-left font-medium">App says</th>
              <th className="px-3 py-2 text-left font-medium"><span className="sr-only">Profile</span></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-amber-100">
            {rows.map((m) => (
              <tr key={m.employeeId}>
                <td className="px-3 py-1.5 align-top text-foreground">{m.guardCode ?? '—'}</td>
                <td className="px-3 py-1.5 align-top text-foreground">
                  <span className="text-muted-foreground">#{m.rowIndex}</span> {m.fileName}
                </td>
                <td className="px-3 py-1.5 align-top text-muted-foreground">{m.appFullName ?? '—'}</td>
                <td className="px-3 py-1.5 align-top text-foreground">{m.fileStatus}</td>
                <td className="px-3 py-1.5 align-top text-muted-foreground">{m.appStatus ? employeeStatusText(m.appStatus) : '—'}</td>
                <td className="px-3 py-1.5 align-top">
                  <Link href={`/dashboard/admin/human-resources/employees/${m.employeeId}`} className={cn(TAP_MD, 'inline-block text-blue-700 hover:underline')}>
                    Open profile
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  )
}

// Per-doc-type breakdown. The headline tiles sum every type together, which
// made the 2026-07-27 import unverifiable without SQL — the owner could see
// "2,220 created" but not which document types they belonged to. One row per
// type turns each acceptance number into something checkable on screen.
function PerTypeTable({ stats }: { stats: Doc201BatchStats }) {
  const perType = { ...zeroPerTypeStats(), ...stats.perType }
  const absent = stats.absentOptionalColumns ?? []
  const total = DOC201_DOC_KEYS.reduce(
    (acc, k) => ({
      created: acc.created + perType[k].created,
      updated: acc.updated + perType[k].updated,
      expiredIncoming: acc.expiredIncoming + perType[k].expiredIncoming,
    }),
    { created: 0, updated: 0, expiredIncoming: 0 },
  )
  return (
    <details className="rounded-lg border border-gray-200 bg-white" open>
      <summary className="cursor-pointer px-3 py-2.5 text-sm font-medium text-gray-900 select-none">
        Breakdown by document type
      </summary>
      <div className="overflow-auto border-t border-gray-200">
        <table className="min-w-full text-sm">
          <thead className="bg-gray-50 text-xs uppercase text-gray-600">
            <tr>
              <th className="px-3 py-2 text-left font-medium">Document</th>
              <th className="px-3 py-2 text-right font-medium">To create</th>
              <th className="px-3 py-2 text-right font-medium">To update</th>
              <th className="px-3 py-2 text-right font-medium">Already expired</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {DOC201_DOC_KEYS.map((k) => (
              absent.includes(k as Doc201OptionalColumnKey) ? (
                <tr key={k}>
                  <td className="px-3 py-1.5 text-gray-800">{DOC201_DOC_SHORT_LABELS[k]}</td>
                  <td colSpan={3} className="px-3 py-1.5 text-right text-gray-400">Not in this file — left as it is</td>
                </tr>
              ) : (
              <tr key={k}>
                <td className="px-3 py-1.5 text-gray-800">{DOC201_DOC_SHORT_LABELS[k]}</td>
                <td className="px-3 py-1.5 text-right text-emerald-700">{perType[k].created}</td>
                <td className="px-3 py-1.5 text-right text-gray-800">{perType[k].updated}</td>
                <td className={`px-3 py-1.5 text-right ${perType[k].expiredIncoming > 0 ? 'text-red-700' : 'text-gray-400'}`}>
                  {perType[k].expiredIncoming}
                </td>
              </tr>
              )
            ))}
          </tbody>
          <tfoot className="border-t border-gray-200 bg-gray-50 text-xs font-medium text-gray-700">
            <tr>
              <td className="px-3 py-2">All record types</td>
              <td className="px-3 py-2 text-right">{total.created}</td>
              <td className="px-3 py-2 text-right">{total.updated}</td>
              <td className="px-3 py-2 text-right">{total.expiredIncoming}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="border-t border-gray-200 px-3 py-2 text-xs text-gray-500">
        &ldquo;Already expired&rdquo; counts rows whose incoming date is in the past as of the import date,
        whether or not the date changed. The Security Licence is not listed — it writes to a different
        place and has its own two tiles above.
      </p>
    </details>
  )
}

// Two "what this file is missing" notices, both amber-informational rather
// than blocking.
//
// The filename-date one exists because renaming an upload silently drops
// file_date: the 2026-07-27 import was uploaded as "import-0723.xls", stored
// file_date = NULL, and would have skewed the NEXT import's newly-expired
// window (which falls back to imported_at). Making it visible turns a silent
// data defect into a choice.
// The as-of-date notice. A duplicate date is the one that damaged the Overview:
// two imports stamped 2026-07-23 landed on one point of the backlog trend, and
// the vs-previous delta read +980 against the wrong one (#814). Cancelling and
// re-uploading under the true date costs nothing here and is impossible later.
function FileDateConflictNotice({ conflict }: { conflict: FileDateConflict | null }) {
  if (!conflict) return null

  if (conflict.kind === 'duplicate') {
    const [first] = conflict.matches
    const more = conflict.matches.length - 1
    return (
      <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
        <span className="font-medium">
          {fileDateLabel(conflict.fileDate)} has already been imported.
        </span>{' '}
        A committed batch carries that same as-of date — imported {fileDateLabel(first.importedOn)}
        {first.sourceFilename ? ` from “${first.sourceFilename}”` : ''}
        {more > 0 ? ` (and ${more} other${more === 1 ? '' : 's'})` : ''}. Two imports sharing a date sit
        on one point of the backlog trend, so the &ldquo;vs previous&rdquo; comparison spans them both.
        If this file is a newer export whose filename still carries the old date, cancel and re-upload it
        renamed to its true date. If it is a corrected re-export of that same list, carry on — the import
        itself is safe either way.
      </p>
    )
  }

  return (
    <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
      <span className="font-medium">
        This file is dated before the last import.
      </span>{' '}
      It is stamped {fileDateLabel(conflict.fileDate)}, but a batch dated{' '}
      {fileDateLabel(conflict.latestFileDate)} was already committed on{' '}
      {fileDateLabel(conflict.latest.importedOn)}. The backlog trend will step backwards, and the
      &ldquo;newly expired&rdquo; window is measured from the wrong end. Cancel and re-upload under the
      correct date unless you are deliberately filling in an older list.
    </p>
  )
}

// The stale-filename notice. `FileDateConflictNotice` above can only see a
// token that collides with, or falls behind, an already-committed batch; a file
// stamped a week early sails past it. This one asks the FILE what day it is:
// nothing in an export can have been issued after the export was taken, so the
// newest implied issue date is a floor the filename cannot argue with. It has
// been 15 and 8 days short on two of the last four imports.
function AsOfStalenessNotice({
  staleness,
  inferred,
  onUse,
  busy,
}: {
  staleness: Doc201AsOfStaleness | null
  inferred: Doc201InferredAsOf | null
  onUse: (date: string) => void
  busy: boolean
}) {
  if (!staleness || staleness.staleByDays === null) return null
  return (
    <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
      <p>
        <span className="font-medium">This file is newer than its filename says.</span>{' '}
        Documents inside it were issued as late as {fileDateLabel(staleness.suggested)} —{' '}
        {staleness.staleByDays} day{staleness.staleByDays === 1 ? '' : 's'} after the date in the name.
        Nothing can be issued after the export was taken, so this list was exported on{' '}
        {fileDateLabel(staleness.suggested)} at the earliest. Importing it under the older date measures
        the backlog total, its point on the trend and the &ldquo;newly expired&rdquo; window against the
        wrong day.
      </p>
      {inferred && <AsOfEvidenceLine inferred={inferred} />}
      <button
        type="button"
        disabled={busy}
        onClick={() => onUse(staleness.suggested)}
        className={cn(TAP_MD, 'mt-2 rounded-md border border-amber-300 bg-white px-3 py-1.5 text-sm font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50')}
      >
        {busy ? 'Re-dating…' : `Use ${fileDateLabel(staleness.suggested)}`}
      </button>
    </div>
  )
}

// How much of the file stands behind the date. One document could be a typo;
// a trickle across the preceding week is a real export cadence — so the count
// is shown rather than asserted away.
function AsOfEvidenceLine({ inferred }: { inferred: Doc201InferredAsOf }) {
  const [newest] = inferred.sample
  if (!newest) return null
  return (
    <p className="mt-1 text-xs text-amber-700">
      {/* No article before {newest.label} — it is a dynamic doc-type name, and
          "a NBI" / "an APE" cannot both be right from one template. */}
      {inferred.corroboratingDocs} document{inferred.corroboratingDocs === 1 ? '' : 's'} in this file
      {inferred.corroboratingDocs === 1 ? ' was' : ' were'} issued in the week to{' '}
      {fileDateLabel(inferred.earliestAsOf)} — the newest expires{' '}
      {fileDateLabel(newest.expiry)} ({newest.label}).
    </p>
  )
}

function PreviewNotices({
  fileDate,
  sourceFilename,
  absentOptionalColumns,
  ignoredDateColumns,
  fileDateConflict,
  ignoredFutureFileDate,
  invalidFileDate,
  inferredAsOf,
  staleness,
  onSetAsOfDate,
  redating,
}: {
  fileDate: string | null
  sourceFilename: string
  absentOptionalColumns: Doc201OptionalColumnKey[]
  ignoredDateColumns: string[]
  fileDateConflict: FileDateConflict | null
  ignoredFutureFileDate: string | null
  invalidFileDate: string | null
  inferredAsOf: Doc201InferredAsOf | null
  staleness: Doc201AsOfStaleness | null
  onSetAsOfDate: (date: string) => void
  redating: boolean
}) {
  // `staleByDays === null` is the no-date-in-filename case, which the notice
  // below already covers — it is not a staleness finding of its own.
  const showStaleness = staleness !== null && staleness.staleByDays !== null
  if (fileDate !== null && absentOptionalColumns.length === 0 && ignoredDateColumns.length === 0 && !fileDateConflict && !showStaleness) return null
  return (
    <div className="space-y-2">
      <AsOfStalenessNotice
        staleness={staleness}
        inferred={inferredAsOf}
        onUse={onSetAsOfDate}
        busy={redating}
      />
      <FileDateConflictNotice conflict={fileDateConflict} />
      {fileDate === null && (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          {ignoredFutureFileDate ? (
            <p>
              <span className="font-medium">Filename date not used.</span>{' '}
              The date in the file name ({fileDateLabel(ignoredFutureFileDate)}) is in the future, so it was
              not used, and this batch will be stamped with the import time instead of the export date — which
              shifts the next import&apos;s &ldquo;newly expired&rdquo; window. The as-of date cannot be in the
              future: set it with &ldquo;Change as-of date&rdquo; above, or cancel and re-upload with the date in the
              file name corrected.
            </p>
          ) : invalidFileDate ? (
            <p>
              <span className="font-medium">Filename date not used.</span>{' '}
              The date in the file name ({invalidFileDate}) is not a real calendar day — set the as-of date above
              with &ldquo;Change as-of date&rdquo;. Until then this batch will be stamped with the import time
              instead of the export date, which shifts the next import&apos;s &ldquo;newly expired&rdquo; window.
            </p>
          ) : (
            <p>
              <span className="font-medium">No date in the filename.</span>{' '}
              &ldquo;{sourceFilename}&rdquo; has no YYYYMMDD date, so this batch will be stamped with the import
              time instead of the export date — which shifts the next import&apos;s &ldquo;newly expired&rdquo;
              window. Set the as-of date with &ldquo;Change as-of date&rdquo; above, or cancel and re-upload under the original filename.
            </p>
          )}
          {staleness && inferredAsOf && (
            <>
              <AsOfEvidenceLine inferred={inferredAsOf} />
              <button
                type="button"
                disabled={redating}
                onClick={() => onSetAsOfDate(staleness.suggested)}
                className={cn(TAP_MD, 'mt-2 rounded-md border border-amber-300 bg-white px-3 py-1.5 text-sm font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50')}
              >
                {redating ? 'Re-dating…' : `Use ${fileDateLabel(staleness.suggested)}`}
              </button>
            </>
          )}
        </div>
      )}
      {absentOptionalColumns.length > 0 && (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          <p className="font-medium">Columns not in this file</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {absentOptionalColumns.map((k) => (
              <li key={k}>
                {DOC201_OPTIONAL_COLUMN_LABELS[k]}: those dates are skipped this round — not changed and not cleared.
              </li>
            ))}
          </ul>
          <p className="mt-1">
            If this is a current export, a header was probably renamed at source.
          </p>
        </div>
      )}
      {ignoredDateColumns.length > 0 && (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          <p className="font-medium">
            {ignoredDateColumns.length === 1 ? 'A column this import does not read' : 'Columns this import does not read'}
          </p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {ignoredDateColumns.map((name, i) => (
              <li key={`${i}-${name}`}>
                &ldquo;{name}&rdquo;: its dates are not saved.
              </li>
            ))}
          </ul>
          <p className="mt-1">
            HR may have added {ignoredDateColumns.length === 1 ? 'this column' : 'these columns'} to the export. The rest of the file imports as usual.
          </p>
        </div>
      )}
    </div>
  )
}

// The as-of date, editable in place. Until this existed the only way to correct
// it was to cancel, rename the .xls on disk and upload again — which is how
// three committed batches ended up carrying a date their contents disagree with.
function AsOfDateField({
  fileDate,
  busy,
  onSet,
}: {
  fileDate: string | null
  busy: boolean
  onSet: (date: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(fileDate ?? '')

  if (!open) {
    return (
      <button
        type="button"
        disabled={busy}
        onClick={() => { setDraft(fileDate ?? ''); setOpen(true) }}
        className={cn(TAP_MD, 'text-sm text-blue-700 underline-offset-2 hover:underline disabled:opacity-50')}
      >
        {busy ? 'Re-dating…' : 'Change as-of date'}
      </button>
    )
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <label htmlFor="doc201-as-of" className="text-sm text-gray-700">As of</label>
      <input
        id="doc201-as-of"
        type="date"
        value={draft}
        max={todayPHT()}
        onChange={(e) => setDraft(e.target.value)}
        className={cn(TAP_MD, 'rounded-md border border-gray-300 px-2 text-sm')}
      />
      <button
        type="button"
        disabled={busy || !draft || draft === fileDate}
        onClick={() => { onSet(draft); setOpen(false) }}
        className={cn(TAP_MD, 'rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50')}
      >
        {busy ? 'Re-dating…' : 'Apply'}
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => setOpen(false)}
        className={cn(TAP_MD, 'rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50')}
      >
        Cancel
      </button>
    </div>
  )
}

function PreviewView({
  preview,
  pending,
  redating,
  error,
  onConfirm,
  onCancel,
  onSetAsOfDate,
  ticked,
  onToggleHeld,
}: {
  preview: Doc201PreviewResult
  pending: boolean
  redating: boolean
  error: string | null
  onConfirm: () => void
  onCancel: () => void
  onSetAsOfDate: (date: string) => void
  ticked: ReadonlySet<string>
  onToggleHeld: (key: string) => void
}) {
  const { stats } = preview
  const busy = pending || redating
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold text-gray-900">Preview import</h1>
        <p className="text-sm text-gray-500">
          {preview.sourceFilename}
          {preview.source ? ` · ${DOC201_SOURCE_LABELS[preview.source]}` : ''}
          {preview.fileDate ? ` · as of ${preview.fileDate}` : ''} — nothing has been saved yet.
        </p>
        <div className="mt-1">
          <AsOfDateField fileDate={preview.fileDate} busy={busy} onSet={onSetAsOfDate} />
        </div>
      </div>

      {error && (
        <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>
      )}

      <PreviewNotices
        fileDate={preview.fileDate}
        sourceFilename={preview.sourceFilename}
        absentOptionalColumns={preview.absentOptionalColumns}
        ignoredDateColumns={preview.ignoredDateColumns}
        fileDateConflict={preview.fileDateConflict}
        ignoredFutureFileDate={preview.ignoredFutureFileDate ?? null}
        invalidFileDate={preview.invalidFileDate ?? null}
        inferredAsOf={preview.inferredAsOf}
        staleness={preview.asOfStaleness}
        onSetAsOfDate={onSetAsOfDate}
        redating={redating}
      />
      <StatGrid stats={stats} view="preview" />
      <PerTypeTable stats={stats} />
      <TrackerDatesKeptTable rows={preview.trackerDatesKept} total={stats.trackerDatesKept ?? 0} ticked={ticked} onToggle={onToggleHeld} disabled={busy} />
      <RenewalConflictsTable rows={preview.renewalConflicts} />
      <DatesMovedEarlierTable rows={preview.datesMovedEarlier} total={stats.datesMovedEarlier ?? 0} />
      <SharedCodesTable stats={stats} />
      <CodeNameMismatchTable stats={stats} />
      <StatusDisagreementTable stats={stats} />
      <UnmatchedRowsTable rows={stats.unmatchedRows} />

      <div className="flex gap-3">
        {/* Disabled while re-dating too: the tiles above are being recomputed,
            so committing mid-flight would import against numbers nobody read. */}
        <button
          type="button"
          disabled={busy}
          onClick={onConfirm}
          className={cn(TAP_MD, 'rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50')}
        >
          {pending ? 'Importing…' : 'Confirm import'}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          className={cn(TAP_MD, 'rounded-md border border-gray-300 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50')}
        >
          Cancel
        </button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Done
// ---------------------------------------------------------------------------

function DoneView({ stats, renewalConflicts, datesMovedEarlier, datesMovedEarlierUnverified, source, sourceFilename, trackerDatesKept }: Doc201DoneResult) {
  return (
    <div className="space-y-4">
      <div className="rounded-md border border-green-200 bg-green-50 p-4 text-sm text-green-800">
        Import committed — {stats.recordsCreated} records created, {stats.recordsUpdated} updated
        {licenceTotal(stats) > 0 && <>, {licenceTotal(stats)} security licences written</>}
        {lescAbsent(stats) && <>, security licences skipped (column not in file)</>}{' '}
        ({stats.renewed} renewed, {stats.newlyExpired} newly expired, {stats.wentBlank} went blank).
      </div>

      {source && (
        <p className="text-sm text-muted-foreground">
          {sourceFilename} · {DOC201_SOURCE_LABELS[source]}
        </p>
      )}

      {(stats.skippedChangedSinceStaged ?? 0) > 0 && (
        <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          {stats.skippedChangedSinceStaged} record{stats.skippedChangedSinceStaged === 1 ? ' was' : 's were'} left as {stats.skippedChangedSinceStaged === 1 ? 'it is' : 'they are'} because {stats.skippedChangedSinceStaged === 1 ? 'it' : 'they'} changed after this import started.
        </p>
      )}

      <StatGrid stats={stats} view="done" />
      <PerTypeTable stats={stats} />
      <TrackerDatesKeptTable rows={trackerDatesKept} total={stats.trackerDatesKept ?? 0} />
      <RenewalConflictsTable rows={renewalConflicts} />
      <DatesMovedEarlierTable rows={datesMovedEarlier} total={stats.datesMovedEarlier ?? 0} done unverified={datesMovedEarlierUnverified} />
      <SharedCodesTable stats={stats} done />
      <CodeNameMismatchTable stats={stats} done />
      <StatusDisagreementTable stats={stats} done />
      <UnmatchedRowsTable rows={stats.unmatchedRows} />

      <Link href={EXPIRING_FILES_PATH} className={cn(TAP_MD, 'inline-block text-sm text-blue-700 hover:underline')}>
        ← Back to 201 Files Audit
      </Link>
    </div>
  )
}
