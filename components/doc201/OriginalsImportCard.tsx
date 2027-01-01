'use client'

// "Originals received" (second card of the 201 import page): HR's tracker sheet says which original 201 papers it holds. The
// workbook is read IN THIS BROWSER (lib/doc201/originals-sheet.ts); the server compares it with the app's documents, the
// admin confirms, and the sheet's new expiry dates are saved first (#595), then the receipts, in chunks. Each run ends by updating the "To check" list of the 201 Files Audit
// (#596); a sheet with nothing to mark can update that list on its own.

import { useRef, useState } from 'react'
import Link from 'next/link'
import { finishOriginalsImport, previewOriginals, recordOriginalsChunk, recordSheetDatesChunk, type DatesProof, type OriginalsOutcome, type SheetDateOutcome, type SignedDates, type SignedPlan } from '@/lib/doc201/originals-actions'
import SheetDatesList, { Day, documentsPath, GuardLink, SHOWN_PER_REASON } from './SheetDatesList'
import { ORIGINALS_DOC_KEYS, OriginalsSheetError, readOriginalsWorkbook, type OriginalsRow, type OriginalsSheet } from '@/lib/doc201/originals-sheet'
import { ORIGINALS_SKIP_LABELS, ORIGINALS_SKIP_REASONS, sameName, type OriginalsPlan, type OriginalsSkipped, type OriginalsToMark } from '@/lib/doc201/originals-plan'
import { toSheetCheckSync } from '@/lib/doc201/sheet-checks'
import type { OriginalsLastUpload } from '@/lib/doc201/originals-last-upload'
import { DOC201_DOC_SHORT_LABELS } from '@/lib/doc201/expiry'
import { downloadCSV, type ColumnDef } from '@/lib/dashboard/csv-export'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText, failedText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { TABLE_NUM, TABLE_TD, TABLE_TH } from '@/lib/ui/table-styles'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const CHUNK = 200
const AUDIT_PATH = '/dashboard/admin/deployment/expiring-files'
const TO_CHECK_PATH = `${AUDIT_PATH}?tab=to-check`
const READ_FAILED = "Could not read that file. In Google Sheets use File, Download, Microsoft Excel (.xlsx)."
const PREVIEW_REJECTED = failedText('Preview')
const SAVE_REJECTED = maybeDoneText('Saving', 'saved')
const CHUNK_FAILED = 'Saving failed — check your connection and try again.'
const SUPERSEDED = 'A newer upload was saved after this preview, so the rest was not saved. To use this file instead, upload it again.'
const FINISH_REJECTED = failedText('Updating the To check list')

/**
 * `uploadToken` is from the FIRST preview of the file: a To check update made since then is newer than the file. The signatures on
 * `plan` and `dates` are that preview's too: the server takes them only with its token.
 */
type Loaded = { importId: string; uploadToken: string; fileName: string; rows: OriginalsRow[]; plan: SignedPlan; toCheckTabFound: boolean
  dates: SignedDates
  /** Every date is saved and `plan.toMark` holds the versions read after that. */
  datesDone: boolean
  /** The server's word that no date of this upload is outstanding; it takes no original without it. */
  datesSignature: string | null }
type Phase = 'idle' | 'reading' | 'preview' | 'saving' | 'stopped' | 'done'
/** How the To check update of one loaded file ended; `importId` keeps it off any other file. */
type ToCheck = { importId: string } & ({ listed: number; opened: number; closed: number } | { error: string; superseded?: true })

/** An item the server has answered for good; 'failed' is sent again. 'superseded' wrote nothing and stops the whole run. */
const isFinal = (o: OriginalsOutcome | SheetDateOutcome | undefined) => !!o && o !== 'failed' && o !== 'superseded'
const NO_DATES: SignedDates = { toChange: [], held: [] }
const paperOf = (i: { employeeId: string; docKey: string }) => `${i.employeeId}|${i.docKey}`
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

const CSV_COLUMNS: ColumnDef<OriginalsSkipped>[] = [
  { label: 'Reason', field: (r) => ORIGINALS_SKIP_LABELS[r.reason] },
  { label: 'Guard code', field: 'guardCode' },
  { label: 'Name in the sheet', field: 'name' },
  { label: 'Name in the app', field: 'appName' },
  { label: 'Sheet row', field: 'rowNo' },
  { label: 'Document', field: (r) => DOC201_DOC_SHORT_LABELS[r.docKey] },
  { label: 'Sheet expiry', field: 'sheetExpiry' },
  { label: 'App expiry', field: 'appExpiry' },
  { label: 'ORIGINAL passed', field: 'passed' },
  // Read at click time (downloadCSV), in the browser.
  { label: 'Documents link (guard in the app)', field: (r) => (r.employeeId ? `${window.location.origin}${documentsPath(r.employeeId)}` : '') },
]

const OUTCOME_LABELS: Record<OriginalsOutcome, string> = {
  marked: 'Marked received',
  already_or_changed: 'Already marked or changed',
  refused: 'Refused',
  superseded: 'Not saved: a newer upload was saved',
  failed: 'Not confirmed yet',
}

/** One paper at one record version: it is sent only while the app still offers exactly this. */
const paperKey = (i: OriginalsToMark) => `${paperOf(i)}|${i.generation}|${i.receivedOn}|${i.expiry}`

function downloadToMark(items: OriginalsToMark[], outcomes: OriginalsOutcome[], unsent: string) {
  const rows = items.map((item, i) => ({ ...item, result: outcomes[i] ? OUTCOME_LABELS[outcomes[i]] : unsent }))
  downloadCSV('originals-to-mark.csv', rows, [
    { label: 'Guard code', field: 'guardCode' },
    { label: 'Name', field: 'guardName' },
    { label: 'Document', field: (r) => DOC201_DOC_SHORT_LABELS[r.docKey] },
    { label: 'Expiry', field: 'expiry' },
    { label: 'Received date', field: 'receivedOn' },
    { label: 'Result', field: 'result' },
  ])
}

export default function OriginalsImportCard({ lastUpload = null }: { lastUpload?: OriginalsLastUpload }) {
  const safeRefresh = useSafeRefresh()
  const [phase, setPhase] = useState<Phase>('idle')
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  /** Aligned with loaded.plan.toMark. */
  const [outcomes, setOutcomes] = useState<OriginalsOutcome[]>([])
  /** Aligned with loaded.dates.toChange. */
  const [dateOutcomes, setDateOutcomes] = useState<SheetDateOutcome[]>([])
  const [error, setError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [finishing, setFinishing] = useState(false)
  const [toCheck, setToCheck] = useState<ToCheck | null>(null)
  const running = useRef(false)
  /** The record version each date save of this file made, with its signature (by paper), kept across a stop and "Try the rest again". */
  const savedVersions = useRef(new Map<string, { generation: string; versionSignature: string }>())
  /** The signature of each date of this file that got a final answer (by paper), kept the same way. */
  const settledDates = useRef(new Map<string, string>())

  async function onPick(e: React.ChangeEvent<HTMLInputElement>) {
    const input = e.currentTarget
    const file = input.files?.[0]
    if (!file) return
    setPhase('reading')
    setLoaded(null)
    setOutcomes([])
    setDateOutcomes([])
    savedVersions.current.clear()
    settledDates.current.clear()
    setError(null)
    let sheet: OriginalsSheet
    try {
      sheet = await readOriginalsWorkbook(await file.arrayBuffer())
    } catch (err) {
      // raw-error-ok: only the reader's own fixed sentence (tab / column names) is shown; anything else gets READ_FAILED
      setError(err instanceof OriginalsSheetError ? err.message : READ_FAILED) // signed-out-ok: a browser-side workbook read, no server action is called here
      setPhase('idle')
      return
    } finally {
      input.value = '' // the same file can be picked again after a fix
    }
    try {
      const res = await previewOriginals({ rows: sheet.rows })
      // The preview writes nothing the page shows, so a refresh an earlier rejected attempt owed still runs.
      const owed = noteServerReached()
      if ('error' in res) {
        setError(res.error)
        setPhase('idle')
      } else {
        // With dates to change, what is shown (and confirmed) is the plan as it will be once they are in.
        setLoaded({
          importId: res.data.importId, uploadToken: res.data.uploadToken, fileName: file.name, rows: sheet.rows, toCheckTabFound: sheet.toCheckTabFound,
          plan: res.data.afterDates ?? res.data, dates: res.data.dates ?? NO_DATES, datesDone: false, datesSignature: res.data.datesDone,
        })
        setPhase('preview')
      }
      if (owed) await safeRefresh()
    } catch (err) {
      if (isNextRedirect(err)) return
      addBreadcrumbLazy('action.rejected', 'doc201-originals:preview')
      setError(actionFailureText(err, PREVIEW_REJECTED))
      setPhase('idle')
      if (!isSignedOutRejection(err)) await safeRefresh()
    }
  }

  /**
   * The end of a run: the server updates the To check list (#596) and repaints once (h21); only when that does not happen is the
   * page refreshed here.
   */
  async function finish({ importId, uploadToken, rows }: Loaded) {
    setFinishing(true)
    const settle = (result: ToCheck) => { setToCheck(result); setFinishing(false) }
    try {
      const res = await finishOriginalsImport({ uploadToken, rows })
      const owed = noteServerReached()
      settle('error' in res ? { importId, error: res.error, superseded: res.superseded } : { importId, ...res.data })
      // A refusal repaints nothing; a failed update already has.
      if ('error' in res && (owed || !res.repainted)) await safeRefresh()
    } catch (err) {
      if (isNextRedirect(err)) return
      addBreadcrumbLazy('action.rejected', 'doc201-originals:finish')
      settle({ importId, error: actionFailureText(err, FINISH_REJECTED) })
      if (!isSignedOutRejection(err)) await safeRefresh()
    }
  }

  /**
   * What the app would offer NOW, read before a retry and after the dates are saved: a receipt that landed on a lost response, or
   * that HR has since undone, is no longer offered and must not be sent again. Null = could not check, so nothing may be sent.
   */
  async function offeredNow(rows: OriginalsRow[], datesProof?: DatesProof): Promise<{ toMark: OriginalsToMark[]; datesDone: string | null } | null> {
    try {
      const res = await previewOriginals({ rows, datesProof })
      const owed = noteServerReached()
      if (!('error' in res)) return res.data
      setError(res.error)
      if (owed) await safeRefresh()
    } catch (err) {
      if (isNextRedirect(err)) return null
      addBreadcrumbLazy('action.rejected', 'doc201-originals:retry-preview')
      setError(actionFailureText(err, PREVIEW_REJECTED))
      if (!isSignedOutRejection(err)) await safeRefresh()
    }
    return null
  }

  /** The new dates, in chunks; true when every one has a final answer. A rejected call throws to save(). */
  async function saveDates({ uploadToken, dates }: Loaded): Promise<boolean> {
    const results = [...dateOutcomes]
    const remaining = dates.toChange.map((_, i) => i).filter((i) => !isFinal(results[i]))
    for (let at = 0; at < remaining.length; at += CHUNK) {
      const indexes = remaining.slice(at, at + CHUNK)
      const items = indexes.map((i) => {
        const { employeeId, docKey, generation, appExpiry, sheetExpiry, signature } = dates.toChange[i]
        return { employeeId, docKey, generation, appExpiry, sheetExpiry, signature }
      })
      const res = await recordSheetDatesChunk({ uploadToken, items })
      if ('error' in res) {
        setError(res.error)
        break
      }
      indexes.forEach((i, k) => {
        results[i] = res.data.outcomes[k]
        const settled = res.data.settledSignatures[k]
        if (settled) settledDates.current.set(paperOf(dates.toChange[i]), settled)
        const generation = res.data.generations[k]
        const versionSignature = res.data.versionSignatures[k]
        if (generation && versionSignature) savedVersions.current.set(paperOf(dates.toChange[i]), { generation, versionSignature })
      })
      setDateOutcomes([...results])
      if (res.data.outcomes.includes('superseded')) {
        setError(SUPERSEDED)
        break
      }
      if (res.data.outcomes.every((o) => o === 'failed')) {
        setError(CHUNK_FAILED)
        break
      }
    }
    return dates.toChange.every((_, i) => isFinal(results[i]))
  }

  async function save() {
    if (!loaded || running.current) return
    running.current = true
    const { uploadToken, rows, dates } = loaded
    let { plan } = loaded
    const retry = phase === 'stopped'
    const datesPending = dates.toChange.length > 0 && !loaded.datesDone
    let results = [...outcomes]
    let signedOut = false
    let complete = false
    setError(null)
    setPhase('saving')
    try {
      // No original goes out while a date is unconfirmed.
      if (!datesPending || await saveDates(loaded)) {
        // The versions moved with the dates; a plain retry asks again too. A first run without dates sends what was confirmed.
        // After the dates, the same read trades their settled signatures for the one the originals need.
        const datesProof = datesPending
          ? { uploadToken, papers: dates.toChange.map((d) => ({ employeeId: d.employeeId, docKey: d.docKey, signature: settledDates.current.get(paperOf(d))! })) }
          : undefined
        const offered = plan.toMark.length && (datesPending || retry) ? await offeredNow(rows, datesProof) : undefined
        if (offered === null) {
          // A plain retry saved nothing, so there is nothing to finish.
          if (!datesPending) {
            setPhase('stopped')
            return
          }
        } else {
          // Only the first preview's or the proof's answer: a plain retry's read answers for itself, not for this upload.
          const datesSignature = datesPending ? offered?.datesDone ?? null : loaded.datesSignature
          if (datesPending) {
            // A paper whose date this upload saved is sent only at the version that save made; every other one, a date that
            // answered 'already' included, only at the version confirmed. One moved by someone else is not sent.
            // No version signature = a date this upload did not save: never sent. The read only says what is still offered.
            const toMark = plan.toMark.map((i) => ({ ...i, ...savedVersions.current.get(paperOf(i)) }))
            const keys = new Set(offered?.toMark.map(paperKey))
            results = toMark.map((i) => (i.versionSignature && keys.has(paperKey(i)) ? undefined : 'already_or_changed')) as OriginalsOutcome[]
            plan = { ...plan, toMark }
            setLoaded({ ...loaded, plan, datesDone: true, datesSignature })
          } else if (offered) {
            const keys = new Set(offered.toMark.map(paperKey))
            plan.toMark.forEach((i, n) => { if (!isFinal(results[n]) && !keys.has(paperKey(i))) results[n] = 'already_or_changed' })
          }
          setOutcomes([...results])
          const remaining = plan.toMark.map((_, i) => i).filter((i) => !isFinal(results[i]))
          for (let at = 0; at < remaining.length; at += CHUNK) {
            const indexes = remaining.slice(at, at + CHUNK)
            const items = indexes.map((i) => {
              const { employeeId, docKey, generation, receivedOn, expiry, signature, versionSignature } = plan.toMark[i]
              return { employeeId, docKey, generation, receivedOn, expiry, signature, versionSignature }
            })
            const res = await recordOriginalsChunk({ uploadToken, datesDone: datesSignature, items })
            if ('error' in res) {
              setError(res.error)
              break
            }
            indexes.forEach((i, k) => { results[i] = res.data.outcomes[k] })
            setOutcomes([...results])
            if (res.data.outcomes.includes('superseded')) {
              setError(SUPERSEDED)
              break
            }
            // Nothing in the chunk got through: the next one would not either.
            if (res.data.outcomes.every((o) => o === 'failed')) {
              setError(CHUNK_FAILED)
              break
            }
          }
          complete = plan.toMark.every((_, i) => isFinal(results[i]))
        }
      }
    } catch (err) {
      if (isNextRedirect(err)) return
      addBreadcrumbLazy('action.rejected', 'doc201-originals:save')
      signedOut = isSignedOutRejection(err)
      setError(actionFailureText(err, SAVE_REJECTED))
    } finally {
      running.current = false
    }
    setPhase(complete ? 'done' : 'stopped')
    // Also after a run that stopped early: part of it is saved. Signed out, the call would only be refused again.
    if (!signedOut) await finish(loaded)
  }

  const busy = phase === 'reading' || phase === 'saving' || finishing
  const plan = loaded?.plan
  const total = plan?.toMark.length ?? 0
  const guards = new Set(plan?.toMark.map((i) => i.employeeId)).size
  const count = (o: OriginalsOutcome) => outcomes.filter((x) => x === o).length
  const checked = outcomes.filter(isFinal).length
  const changes = loaded?.dates.toChange.length ?? 0
  const datesChecked = dateOutcomes.filter(isFinal).length
  const dateCount = (o: SheetDateOutcome) => dateOutcomes.filter((x) => x === o).length
  const datesPending = changes > 0 && !loaded?.datesDone
  // A newer upload won: sending this file again would only be refused again.
  const overtaken = dateOutcomes.includes('superseded') || outcomes.includes('superseded')
  const marking = `${plural(total, 'original')} received`
  const saveLabel = changes === 0 ? `Mark ${marking}` : total === 0 ? `Change ${plural(changes, 'date')}` : `Change ${plural(changes, 'date')} and mark ${marking}`
  const willMark = `${plural(total, 'original')} for ${plural(guards, 'guard')} will be marked received`
  const confirm = changes === 0
    ? { title: 'Mark these originals received?', description: `${willMark}. A wrong one can only be undone one at a time, on the guard's documents.`, label: 'Mark received' }
    : total === 0
      ? { title: 'Change these dates?', description: `${plural(changes, 'expiry date')} will be changed to the sheet's. A wrong one can only be changed back one at a time, on the guard's documents.`, label: 'Change dates' }
      : { title: 'Change these dates and mark these originals received?', description: `${plural(changes, 'expiry date')} will be saved first, then ${willMark}. A wrong one can only be changed back one at a time, on the guard's documents.`, label: 'Change and mark' }
  const sync = phase === 'preview' && plan ? toSheetCheckSync(plan) : null
  const result = toCheck && toCheck.importId === loaded?.importId ? toCheck : null

  return (
    <Panel title="Originals received">
      <div className="space-y-4 text-sm">
        <p className="text-muted-foreground">
          Upload HR&apos;s 201 tracker sheet to load its new expiry dates and to mark which original papers HR already holds. In
          Google Sheets: File → Download → Microsoft Excel (.xlsx). Nothing is saved until you confirm.
        </p>
        <p className="text-muted-foreground">
          The received date is the &quot;ORIGINAL Passed&quot; date in the sheet. HR filled some of those in by counting back from
          the expiry date, so it is not always the exact day the paper arrived.
        </p>
        <LastUpload lastUpload={lastUpload} />
        {/* Gone once a sheet is picked: leaving the page would lose the preview. */}
        {phase === 'idle' && !loaded && (
          <Link href="/dashboard/admin/deployment/expiring-files?tab=receive" className={cn(TAP_MD, 'inline-flex items-center text-link underline')}>
            Receive one guard&apos;s originals instead
          </Link>
        )}
        <label className="block font-medium">
          Tracker sheet (.xlsx)
          <input
            type="file"
            accept=".xlsx"
            disabled={busy}
            onChange={onPick}
            className={cn(TAP_MD, 'mt-1 block w-full text-base file:mr-3 file:rounded-md file:border file:bg-muted file:px-3 file:py-2 md:text-sm')}
          />
        </label>
        {phase === 'reading' && <p role="status">Reading the sheet…</p>}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {loaded && plan && (
          <div className="space-y-4">
            <p className="break-words text-muted-foreground">File: {loaded.fileName}</p>
            {phase === 'preview' && (
              <p className="text-base font-semibold">
                {total > 0
                  ? `${plural(total, 'original')} for ${plural(guards, 'guard')} will be marked received`
                  : 'Nothing to mark: no original in this sheet is new and fits the app.'}
              </p>
            )}
            {phase === 'preview' && changes > 0 && <p>{plural(changes, 'expiry date')} will be changed first.</p>}
            {!!sync?.rows.length && !result && (
              <p>{plural(sync.rows.length, 'paper')} will be listed under To check once {total + changes > 0 ? 'confirmed' : 'you update the list'}.</p>
            )}
            <p className="text-muted-foreground">Neuro-Psych is not loaded: the sheet uses a different validity for it.</p>
            {!loaded.toCheckTabFound && (
              <p className="text-muted-foreground">
                The &quot;K. To Check&quot; list was not found in this file, so originals the re-audit could not find were not checked.
              </p>
            )}
            {phase !== 'saving' && <SheetDatesList dates={loaded.dates} outcomes={dateOutcomes} unsent={phase === 'preview' ? 'To change' : 'Not confirmed yet'} />}
            <PlanTable plan={plan} />
            {total > 0 && phase !== 'saving' && (
              <Button type="button" variant="outline" className={TAP_MD} onClick={() => downloadToMark(plan.toMark, outcomes, phase === 'preview' ? 'To mark' : 'Not confirmed yet')}>
                Download list
              </Button>
            )}
            <SkippedList skipped={plan.skipped} />

            <p role="status" aria-live="polite" className={cn(phase === 'preview' && 'sr-only')}>
              {phase !== 'preview' && (datesPending ? `Checked ${datesChecked} of ${plural(changes, 'date')}` : `Checked ${checked} of ${total}`)}
            </p>
            {(phase === 'stopped' || phase === 'done') && (
              <div className="space-y-2">
                {changes > 0 && (
                  <ul className="list-disc pl-5">
                    <li>Dates changed: {dateCount('changed')}</li>
                    <li>Dates already the same: {dateCount('already')}</li>
                    <li>Dates changed in the app since the preview: {dateCount('stale')}</li>
                    <li>Dates held back: {dateCount('held')}</li>
                    <li>Dates not confirmed yet: {changes - datesChecked}</li>
                  </ul>
                )}
                {datesPending && total > 0 && (
                  <p>Originals were not marked yet{datesChecked < changes ? ' because some dates are not confirmed' : ''}.</p>
                )}
                <ul className="list-disc pl-5">
                  <li>Marked received: {count('marked')}</li>
                  <li>Already marked or changed since the preview: {count('already_or_changed')}</li>
                  <li>Refused: {count('refused')}</li>
                  <li>Not confirmed yet: {total - checked}</li>
                </ul>
                {count('already_or_changed') > 0 && <p>If one of these still needs marking, the next upload of the sheet offers it again.</p>}
                <Link href={AUDIT_PATH} className={cn(TAP_MD, 'inline-flex items-center text-link underline')}>
                  Open the 201 Files Audit
                </Link>
              </div>
            )}
            {phase === 'stopped' && !overtaken && (
              <Button type="button" className={TAP_MD} disabled={finishing} onClick={save}>Try the rest again</Button>
            )}
            {phase === 'preview' && total + changes > 0 && (
              <Button type="button" className={cn(TAP_MD, 'h-auto whitespace-normal')} onClick={() => setConfirming(true)}>{saveLabel}</Button>
            )}
            {finishing && <p role="status">Updating the To check list…</p>}
            {result && phase !== 'saving' && ('error' in result ? (
              <div className="space-y-2">
                <Alert variant="destructive">
                  <AlertDescription>
                    {checked > 0 ? 'The originals result stands, but the' : 'The'} To check list was not updated. {result.error}
                  </AlertDescription>
                </Alert>
                {/* A newer upload won: sending this file again would only be refused again. */}
                {!result.superseded && (
                  <Button type="button" className={TAP_MD} disabled={finishing} onClick={() => void finish(loaded)}>Update the To check list</Button>
                )}
              </div>
            ) : (
              <div role="status">
                <p>To check: {plural(result.listed, 'paper')} ({result.opened} new, {result.closed} settled)</p>
                <Link href={TO_CHECK_PATH} className={cn(TAP_MD, 'inline-flex items-center text-link underline')}>
                  Open the To check list
                </Link>
              </div>
            ))}
            {/* Nothing to mark has no confirm step: the list alone is updated, no original is written. */}
            {!result && total + changes === 0 && !!sync?.scope.length && (
              <Button type="button" className={TAP_MD} disabled={finishing} onClick={() => void finish(loaded)}>Update the To check list</Button>
            )}
          </div>
        )}
      </div>
      <ConfirmActionDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={confirm.title}
        description={confirm.description}
        confirmLabel={confirm.label}
        onConfirm={() => { setConfirming(false); void save() }}
      />
    </Panel>
  )
}

function LastUpload({ lastUpload }: { lastUpload: OriginalsLastUpload }) {
  if (!lastUpload) return null
  if (lastUpload === 'failed') return <p className="text-muted-foreground">Could not load the last upload.</p>
  return (
    <p className="break-words">
      Last upload: <PhtDateTime value={lastUpload.at} preset="medium" /> by {lastUpload.by ?? 'an unknown user'},{' '}
      {plural(lastUpload.marked, 'original')} marked received{lastUpload.changed > 0 && `, ${plural(lastUpload.changed, 'date')} changed`}.
    </p>
  )
}

/** Who the sheet row is about, linked to the app's guard under that code. When the names differ (a reused code on a departed guard's row too), both are shown and the link is on the app's. */
function SkippedGuard({ s }: { s: OriginalsSkipped }) {
  const code = s.guardCode || 'No code'
  if (s.reason === 'name_differs' || (s.employeeId && !sameName(s.name, s.appName))) {
    return (
      <>
        <span className="font-medium">{code}</span> · Name in the sheet: <span className="font-medium">{s.name || 'blank'}</span> · Name in the app:{' '}
        {s.employeeId
          ? <GuardLink employeeId={s.employeeId}>{s.appName || 'blank'}</GuardLink>
          : <span className="font-medium">{s.appName || 'blank'}</span>}
      </>
    )
  }
  const label = <span className="font-medium">{code} {s.name}</span>
  return s.employeeId ? <GuardLink employeeId={s.employeeId}>{label}</GuardLink> : label
}

function PlanTable({ plan }: { plan: OriginalsPlan }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse">
        <thead>
          <tr className="border-b">
            <th scope="col" className={cn(TABLE_TH, 'text-left')}>Document</th>
            <th scope="col" className={cn(TABLE_TH, TABLE_NUM)}>To mark</th>
            <th scope="col" className={cn(TABLE_TH, TABLE_NUM)}>Already marked</th>
            <th scope="col" className={cn(TABLE_TH, TABLE_NUM)}>Skipped</th>
          </tr>
        </thead>
        <tbody>
          {ORIGINALS_DOC_KEYS.map((key) => (
            <tr key={key} className="border-b">
              <th scope="row" className={cn(TABLE_TD, 'text-left font-medium')}>{DOC201_DOC_SHORT_LABELS[key]}</th>
              {[plan.toMark, plan.already, plan.skipped].map((list, i) => (
                <td key={i} className={cn(TABLE_TD, TABLE_NUM)}>{list.filter((item) => item.docKey === key).length}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function SkippedList({ skipped }: { skipped: OriginalsSkipped[] }) {
  if (skipped.length === 0) return null
  return (
    <div className="space-y-2">
      <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
        <h3 className="font-semibold">Skipped: {skipped.length}</h3>
        <Button type="button" variant="outline" className={TAP_MD} onClick={() => downloadCSV('originals-skipped.csv', skipped, CSV_COLUMNS)}>
          Download skipped list
        </Button>
      </div>
      {ORIGINALS_SKIP_REASONS.map((reason) => {
        const rows = skipped.filter((s) => s.reason === reason)
        if (rows.length === 0) return null
        return (
          <details key={reason} className="rounded-md border px-3">
            <summary className={cn(TAP_MD, 'cursor-pointer py-2 font-medium')}>
              {ORIGINALS_SKIP_LABELS[reason]} ({rows.length})
            </summary>
            <ul className="space-y-1 pb-3">
              {rows.slice(0, SHOWN_PER_REASON).map((s, i) => (
                <li key={i} className="break-words">
                  <SkippedGuard s={s} /> · sheet row {s.rowNo} · {DOC201_DOC_SHORT_LABELS[s.docKey]} · sheet expiry{' '}
                  <Day ymd={s.sheetExpiry} /> · app expiry <Day ymd={s.appExpiry} /> · passed <Day ymd={s.passed} />
                </li>
              ))}
            </ul>
            {rows.length > SHOWN_PER_REASON && (
              <p className="pb-3 text-muted-foreground">Showing the first {SHOWN_PER_REASON} of {rows.length}</p>
            )}
          </details>
        )
      })}
    </div>
  )
}
