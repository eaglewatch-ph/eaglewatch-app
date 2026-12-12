'use client'

// Workbook import card (plan Task 14). The admin picks McDo's responses export (.xlsx, or "Download as CSV UTF-8"); it is reduced
// IN THIS BROWSER to six matching fields per response (other agencies' narratives never leave the page), uploaded in chunks, and
// matched once against our unsent reports. The admin sees the match rate (matched / EAGLEWATCH responses) and confirms it: the
// backlog switch needs that confirmation. Confirming does not send anything.
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { reduceWorkbook, type ReducedWorkbook } from '@/lib/mcdo-form/import/reduce-workbook'
import type { LoosePreviewView } from '@/lib/mcdo-form/import/loose-view'
import { chunkRows, toChunkRow, type ImportSummary } from '@/lib/mcdo-form/import/chunks'
import LooseUndoButton from './LooseUndoButton'
import McdoLooseDuplicates from './McdoLooseDuplicates'
import { confirmImport, finishMcdoImport, importMcdoChunk } from './actions'
import { useRunner } from './useRunner'
import type { EarlierLooseImport, ImportView } from './types'

const READ_FAILED = "Could not read that file. Use McDo's workbook as .xlsx, or File > Export > Download as CSV UTF-8."
const OUR_AGENCY = 'eaglewatch'

type Shown = { id: string; filename: string; confirmed: boolean; finishedAt: string | null; summary: ImportSummary; loose?: LoosePreviewView | null }

const pct = (n: number) => `${n.toFixed(1)}%`

function Summary({ s }: { s: ImportSummary }) {
  const lines: Array<[string, number, string?]> = [
    ['Set aside as duplicates (hand-filed in McDo, so we will not send them)', s.skippedAsDuplicate],
    ['Unclear sends confirmed as sent', s.resolvedUncertain],
    ['Already ours (sent by this app or confirmed earlier)', s.ours],
    ['Matched by an earlier import', s.alreadyLinked],
    ['Could not be paired safely (still sent as normal)', s.ambiguous],
    ['No matching report here (nothing to do)', s.unmatched],
    ['Changed or sent while matching (left alone)', s.stale],
    ['Could not be saved (upload the same file again)', s.failed],
  ]
  return (
    <div className="mt-3" aria-live="polite">
      <p className="text-sm text-gray-900">
        <span className="font-semibold">Match rate: {pct(s.matchRatePct)}</span>{' '}
        <span className="text-gray-700">({s.matchedRows} of {s.eaglewatchRows} EAGLEWATCH responses are tied to one of our reports; {s.totalRows} rows read in all)</span>
      </p>
      <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-gray-700" aria-label="Import result">
        {lines.map(([label, n]) => <li key={label}>{label}: {n}</li>)}
      </ul>
    </div>
  )
}

export default function McdoImportCard({ latestImport, earlierLooseImports = [], importConfirmedAt, canEdit }: { latestImport: ImportView | null; earlierLooseImports?: EarlierLooseImport[]; importConfirmedAt: string | null; canEdit: boolean }) {
  const { busy, run } = useRunner('The import', 'saved', 'mcdo-uir-stats:import')
  const [file, setFile] = useState<{ name: string; reduced: ReducedWorkbook } | null>(null)
  const [readError, setReadError] = useState<string | null>(null)
  const [reading, setReading] = useState(false)
  const [progress, setProgress] = useState<string | null>(null)
  const [result, setResult] = useState<Shown | null>(null)
  const [confirmedLocal, setConfirmedLocal] = useState(false)
  const [openUpload, setOpenUpload] = useState(false)
  const [openConfirm, setOpenConfirm] = useState(false)
  // links undone from an earlier import in this session: the row shrinks and disappears at 0 without waiting for the page to reload.
  // `from` is the server count the tally was taken against: once the page revalidates and the count changes, the server's number is used as is.
  const [undoneEarlier, setUndoneEarlier] = useState<Record<string, { from: number; undone: number }>>({})
  const earlierLeft = earlierLooseImports
    .map((e) => {
      const u = undoneEarlier[e.id]
      return { ...e, serverLinks: e.looseLinks, looseLinks: u && u.from === e.looseLinks ? Math.max(0, e.looseLinks - u.undone) : e.looseLinks }
    })
    .filter((e) => e.looseLinks > 0)

  const shown: Shown | null = result ?? latestImport
  const confirmed = confirmedLocal || shown?.confirmed === true
  const eagleInFile = file ? file.reduced.rows.filter((r) => r.agency.replace(/\s+/g, ' ').trim().toLowerCase() === OUR_AGENCY).length : 0

  async function onPick(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0]
    setFile(null)
    setReadError(null)
    if (!f) return
    setReading(true)
    try {
      setFile({ name: f.name, reduced: await reduceWorkbook(await f.arrayBuffer(), f.name) })
    } catch (err) {
      // raw-error-ok: only reduceWorkbook's own fixed "doesn't look like McDo's responses export" sentence is shown; any other error gets READ_FAILED
      setReadError(err instanceof Error && err.message.includes("McDo's responses export") ? err.message : READ_FAILED) // signed-out-ok: a client-side workbook parse, no server action is called here
    } finally {
      setReading(false)
    }
  }

  async function upload() {
    if (!file) return
    const chunks = chunkRows(file.reduced.rows.map(toChunkRow))
    const res = await run(
      'upload',
      async () => {
        let importId: string | null = null
        for (let i = 0; i < chunks.length; i++) {
          setProgress(`Uploading part ${i + 1} of ${chunks.length}…`)
          const r = await importMcdoChunk(importId, chunks[i], file.name)
          if ('error' in r) return r
          importId = r.data.importId
        }
        setProgress('Matching against our reports…')
        if (!importId) return { error: 'The file has no rows to import.' }
        return finishMcdoImport(importId)
      },
      (d) => `Matched. ${d.summary.skippedAsDuplicate} reports set aside as duplicates.`,
    )
    setProgress(null)
    if (res) {
      setOpenUpload(false)
      setFile(null)
      setResult({ id: res.data.importId, filename: file.name, confirmed: false, finishedAt: null, summary: res.data.summary })
      setConfirmedLocal(false)
    }
  }

  async function confirm() {
    if (!shown) return
    const res = await run('confirm', () => confirmImport(shown.id), 'Import confirmed. The backlog switch can now be turned on.')
    if (res) {
      setOpenConfirm(false)
      setConfirmedLocal(true)
    }
  }

  return (
    <section aria-labelledby="mcdo-import-h" className="rounded-lg border border-gray-200 bg-white p-4" data-slot="mcdo-import-card">
      <h2 id="mcdo-import-h" className="text-base font-semibold text-gray-900">Workbook import</h2>
      <p className="mt-1 text-sm text-gray-600">
        Upload McDo&apos;s responses export so reports already filed by hand are not sent twice. The file is read in your browser; only each response&apos;s
        number, store, dates and type are sent to us, never the report text or other agencies&apos; details.
      </p>
      <p className="mt-1 text-sm text-gray-700">
        {importConfirmedAt ? <>Import confirmed <PhtDateTime value={importConfirmedAt} preset="medium" />.</> : 'No import has been confirmed yet. The backlog cannot be switched on until one is.'}
      </p>

      <div className="mt-3 flex flex-wrap items-end gap-2">
        <label className="text-xs text-gray-600">McDo responses file (.xlsx or CSV)
          <input type="file" accept=".xlsx,.csv,.txt" className="mt-1 block text-sm" onChange={(e) => void onPick(e)} disabled={!canEdit || busy !== null || reading} />
        </label>
        <Button type="button" size="sm" disabled={!canEdit || !file || busy !== null} onClick={() => setOpenUpload(true)}>
          {busy === 'upload' ? 'Importing…' : 'Upload and match…'}
        </Button>
      </div>
      {reading ? <p className="mt-2 text-xs text-gray-600">Reading the file…</p> : null}
      {readError ? <p role="alert" className="mt-2 text-sm text-red-700">{readError}</p> : null}
      {file ? (
        <div className="mt-2 text-sm text-gray-700">
          <p>{file.name}: {file.reduced.rows.length} responses read, {eagleInFile} from EAGLEWATCH.</p>
          {file.reduced.warnings.map((w) => <p key={w} className="text-xs text-amber-800">{w}</p>)}
        </div>
      ) : null}
      {progress ? <p role="status" className="mt-2 text-xs text-gray-600">{progress}</p> : null}

      {shown ? (
        <div className="mt-4 border-t border-gray-100 pt-3">
          <p className="text-sm font-medium text-gray-900">
            Latest import: {shown.filename}
            {shown.finishedAt ? <span className="font-normal text-gray-500"> · <PhtDateTime value={shown.finishedAt} preset="medium" /></span> : null}
            {confirmed ? <span className="ml-2 text-green-700">confirmed</span> : <span className="ml-2 text-amber-800">waiting for your check</span>}
          </p>
          <Summary s={shown.summary} />
          {!confirmed ? (
            <Button type="button" size="sm" className="mt-2" disabled={!canEdit || busy !== null} onClick={() => setOpenConfirm(true)}>
              {busy === 'confirm' ? 'Confirming…' : 'Confirm import…'}
            </Button>
          ) : null}
          <McdoLooseDuplicates key={shown.id} importId={shown.id} initial={shown.loose ?? null} canEdit={canEdit} />
        </div>
      ) : null}

      {earlierLeft.length > 0 ? (
        <div className="mt-4 border-t border-gray-100 pt-3" data-slot="mcdo-earlier-loose">
          <p className="text-sm font-medium text-gray-900">Likely-duplicate links from earlier imports</p>
          <p className="mt-1 text-xs text-gray-600">Undo a wrong batch from an older import. The latest import's links are above.</p>
          <ul className="mt-1 space-y-1" aria-label="Earlier imports with likely-duplicate links">
            {earlierLeft.map((e) => (
              <li key={e.id} className="text-sm text-gray-900">
                {e.filename}
                {e.finishedAt ? <span className="text-gray-500"> · <PhtDateTime value={e.finishedAt} preset="medium" /></span> : null}
                <div>
                  <LooseUndoButton
                    importId={e.id} looseLinks={e.looseLinks} canEdit={canEdit}
                    onUndone={(undone) => setUndoneEarlier((m) => {
                      const prev = m[e.id]
                      const sameBase = prev?.from === e.serverLinks
                      return { ...m, [e.id]: { from: e.serverLinks, undone: (sameBase ? prev.undone : 0) + undone } }
                    })}
                  />
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <ConfirmActionDialog
        open={openUpload} onOpenChange={setOpenUpload} pending={busy !== null} title="Upload and match this file?" confirmLabel="Upload and match" pendingLabel="Importing…"
        description="Reports that clearly match a response already in McDo's form are set aside as duplicates and will not be sent. Reports we could not tell apart are left alone and sent as normal. Nothing is sent to McDo by this step."
        onConfirm={() => void upload()}
      />
      <ConfirmActionDialog
        open={openConfirm} onOpenChange={setOpenConfirm} pending={busy !== null} title="Confirm this import?" confirmLabel="Confirm import" pendingLabel="Confirming…"
        description={shown ? `You have checked the match rate (${pct(shown.summary.matchRatePct)} of EAGLEWATCH responses matched). Confirming lets the backlog switch be turned on; it does not send anything.` : ''}
        onConfirm={() => void confirm()}
      />
    </section>
  )
}
