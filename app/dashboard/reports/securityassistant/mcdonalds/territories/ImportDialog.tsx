'use client'

// "Import moves" dialog for a draft proposal: pick a .csv / .xlsx of "store -> SA" moves, read it HERE in the browser (the
// file never leaves the page until the admin commits the settled rows), preview it in three sections, let the admin settle
// what the matcher was unsure about, then write everything with ONE importProposalRows call.
//
//   Matched          a store and an SA were found with confidence (or the admin settled the row below);
//   Needs attention  a medium-confidence store match to confirm, an SA to pick, or a "New SA - <name>" label to accept;
//   Rejected         the row cannot be used, with the reason. Never written.
//
// Rows left unresolved are excluded and counted. A row the admin settles onto an SA who already covers the store is listed
// under "Already covered" (not Matched, not a repeat) and never written, like the auto-matched no-change rows. The commit passes `{ revalidate: false }` and hands the result to the page
// (`onImported`), which paints the read-back rows and owes the one batched revalidation (h21/h22). A refused batch writes
// nothing: each refused row is listed with a fixed sentence for its `problem` code. A REJECTED call shows fixed retry text,
// leaves a breadcrumb and refreshes once (h34). The file's name and contents are never logged (h14).
//
// The parser pulls in the spreadsheet library, so it is loaded on the first file pick rather than with the page.
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import type {
  ImportAttentionRow,
  ImportDecisions,
  ImportPreview,
  ImportRejectedRow,
} from '@/lib/sa-territories/import-parse'
import type { ProposalRow } from '@/lib/sa-territories/proposals'
import { MCDO_TERRITORY_CLIENT, type TerritoryClientConfig } from '@/lib/sa-territories/clients'
import type { ClassifiedStore } from '@/lib/sa-territories/types'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import { isTopFocusTrap, useFocusTrap } from '@/lib/use-focus-trap'
import { cn } from '@/lib/utils'
import { importProposalRows } from './actions'
import NotInAppNote from './NotInAppNote'

type ImportLib = typeof import('@/lib/sa-territories/import-parse')

export interface ImportDialogSa {
  employeeId: string
  name: string
}

export interface ImportDialogProps {
  proposalId: string
  proposalName: string
  /** Every store the page classified (all eligible; needs-review ones are flagged and rejected by the matcher). */
  stores: readonly ClassifiedStore[]
  /** Stores the selected proposal already holds a saved move for: a row naming such a store's current SA replaces that move (R2-B1). */
  proposalStoreIds?: readonly string[]
  /** The pickable SAs the editor uses. */
  sas: readonly ImportDialogSa[]
  onClose: () => void
  /** The viewer may open the employee-create form, so a "not in the app" SA row links to it. */
  canCreateEmployee?: boolean
  /** Which client's page this is (wording only). Defaults to McDonald's. */
  client?: TerritoryClientConfig
  /** The import landed: `rows` is the proposal's rows read back after the write, or null when the read-back failed. */
  /** `storeIds` = the stores the import wrote a row for (the page classifies them against the saved rows it reads back). */
  onImported: (result: { proposalId: string; upserted: number; moves: number | null; noChange: number | null; rows: ProposalRow[] | null }, storeIds: string[]) => void
}

const MAX_FILE_BYTES = 5 * 1024 * 1024
const LABEL_CHOICE = '__label__'

// Fixed sentences for the `problem` codes `sa_territory_import_rows` can refuse a row with.
const problemText = (clientLabel: string): Record<string, string> => ({
  store_not_eligible: `This store is not an active ${clientLabel} store, so it cannot be moved.`,
  terminated_store: 'This store has been terminated, so it cannot be moved.',
  needs_review: 'This store has an inconsistent SA assignment. Fix it first (see the needs-review list).',
  target_not_found: 'This SA could not be found. Refresh the page and try again.',
  target_not_sa: 'This employee is not a Security Assistant.',
  inactive_target: 'This SA is no longer active.',
  invalid_label: 'The SA label must be 1 to 80 characters.',
  missing_target: 'No SA or label was given for this row.',
  ambiguous_target: 'This row names both an SA and a label.',
  duplicate_store: 'This store appears more than once in the import.',
})
const PROBLEM_FALLBACK = 'This row was refused.'

const BTN = cn(TAP_ALWAYS, 'rounded border border-gray-300 bg-white px-3 text-sm text-gray-800 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50')
const PRIMARY = cn(TAP_ALWAYS, 'rounded border border-blue-700 bg-blue-700 px-3 text-sm text-white disabled:cursor-not-allowed disabled:opacity-50')
const SELECT = cn(TAP_SELECT_ALWAYS, 'rounded border border-gray-300 bg-white px-2 text-sm text-gray-900')

interface Settled {
  row: number
  detachmentId: string
  storeName: string
  storeCode: string | null
  saText: string
  /** True when the admin settled it (it can be reopened). */
  fromAttention: boolean
  /** The chosen SA already covers the store, so the row adds nothing (listed apart from Matched, not written). */
  alreadyCovered: boolean
}

interface RefusedLine {
  key: string
  label: string
  sentence: string
}

const storeText = (r: { rawStoreCode: string | null; rawStoreName: string | null }): string =>
  r.rawStoreName ?? r.rawStoreCode ?? 'No store'

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** What an attention row resolves to under the admin's choices, or null while something is still open. */
function settleAttention(
  lib: ImportLib,
  a: ImportAttentionRow,
  d: ImportDecisions[number] | undefined,
  saNames: ReadonlyMap<string, string>,
): Settled | null {
  const r = lib.resolveAttention(a, d)
  if (!r) return null
  const { store } = r
  const saText = r.employeeId
    ? (saNames.get(r.employeeId) ?? a.saCandidates.find((c) => c.employeeId === r.employeeId)?.name ?? 'Selected SA')
    : `${r.label} (not in the app yet)`
  return {
    row: a.row,
    detachmentId: store.detachmentId,
    storeName: store.name,
    storeCode: store.storeCode,
    saText,
    fromAttention: true,
    alreadyCovered: r.alreadyCovered,
  }
}

export default function ImportDialog({ proposalId, proposalName, stores, proposalStoreIds, sas, onClose, onImported, canCreateEmployee = false, client = MCDO_TERRITORY_CLIENT }: ImportDialogProps) {
  const safeRefresh = useSafeRefresh()
  const dialogRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const [lib, setLib] = useState<ImportLib | null>(null)
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [decisions, setDecisions] = useState<ImportDecisions>({})
  const [reading, setReading] = useState(false)
  const [readError, setReadError] = useState<string | null>(null)
  const [committing, setCommitting] = useState(false)
  const [commitError, setCommitError] = useState<string | null>(null)
  const [refused, setRefused] = useState<RefusedLine[] | null>(null)

  useFocusTrap(true, dialogRef)

  const busy = reading || committing
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const busyRef = useRef(busy)
  busyRef.current = busy
  // Escape closes, like the sibling dialogs; it is ignored mid-commit (the write is in flight) and when a layer above owns it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || busyRef.current) return
      if (!isTopFocusTrap(dialogRef.current)) return
      closeRef.current()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  const saNames = useMemo(() => new Map(sas.map((s) => [s.employeeId, s.name])), [sas])

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setReadError(null)
    setCommitError(null)
    setRefused(null)
    const isXlsx = /\.xlsx$/i.test(file.name)
    if (!isXlsx && !/\.csv$/i.test(file.name)) {
      setPreview(null)
      setReadError('Choose a .csv or .xlsx file.')
      return
    }
    if (file.size > MAX_FILE_BYTES) {
      setPreview(null)
      setReadError('That file is too large (5 MB at most).')
      return
    }
    setReading(true)
    try {
      const mod = await import('@/lib/sa-territories/import-parse')
      const parseOpts = { storeCodes: client.hasStoreCodes }
      const grid = isXlsx
        ? mod.parseImportXlsx(new Uint8Array(await file.arrayBuffer()), parseOpts)
        : mod.parseImportCsv(await file.text(), parseOpts)
      if (grid.error !== null) {
        setPreview(null)
        setReadError(grid.error)
        return
      }
      if (grid.rows.length === 0) {
        setPreview(null)
        setReadError('The file has a header but no rows.')
        return
      }
      setLib(mod)
      setDecisions({})
      setPreview(
        mod.buildImportPreview(grid.rows, {
          stores: mod.importStoresFromClassified(stores, new Set(proposalStoreIds)),
          sas: sas.map((s) => ({ employeeId: s.employeeId, name: s.name })),
        }),
      )
    } catch {
      addBreadcrumbLazy('action.rejected', 'sa-territories:import-read')
      setPreview(null)
      // signed-out-ok: a client-side file parse, no server action is called in this try
      setReadError('Could not read that file. Check that it is a .csv or .xlsx and try again.')
    } finally {
      setReading(false)
    }
  }

  // ---- the three sections under the current choices ---------------------------------------------------------------
  const view = useMemo(() => {
    if (!preview || !lib) return null
    const settled: Settled[] = preview.matched.map((m) => ({
      row: m.row,
      detachmentId: m.detachmentId,
      storeName: m.storeName,
      storeCode: m.storeCode,
      saText: m.saName,
      fromAttention: false,
      alreadyCovered: false,
    }))
    const covered: Settled[] = []
    const open: ImportAttentionRow[] = []
    for (const a of preview.attention) {
      const s = settleAttention(lib, a, decisions[a.row], saNames)
      if (!s) open.push(a)
      else if (s.alreadyCovered) covered.push(s)
      else settled.push(s)
    }
    settled.sort((x, y) => x.row - y.row)
    covered.sort((x, y) => x.row - y.row)
    return { settled, covered, open }
  }, [lib, preview, decisions, saNames])

  const payload = useMemo(() => (lib && preview ? lib.buildImportPayload(preview, decisions) : []), [lib, preview, decisions])
  // A confirmed store may already be on another row: the payload keeps one entry per store, so say so.
  const skippedRepeats = view ? view.settled.length - payload.length : 0

  function setStoreChoice(row: number, detachmentId: string) {
    setDecisions((prev) => ({ ...prev, [row]: { ...prev[row], detachmentId: detachmentId || undefined } }))
  }
  function setSaChoice(a: ImportAttentionRow, value: string) {
    setDecisions((prev) => {
      const next = { ...prev[a.row] }
      if (value === '') delete next.sa
      else if (value === LABEL_CHOICE) next.sa = { label: a.suggestedLabel ?? '' }
      else next.sa = { employeeId: value }
      return { ...prev, [a.row]: next }
    })
  }
  function reopen(row: number) {
    setDecisions((prev) => {
      const next = { ...prev }
      delete next[row]
      return next
    })
  }

  async function commit() {
    if (busy || !view || payload.length === 0) return
    setCommitting(true)
    setCommitError(null)
    setRefused(null)
    try {
      const res = await importProposalRows({ proposalId, rows: payload }, { revalidate: false })
      // The server answered. An ok write is followed by the page's one batched revalidation (onImported -> adoptRows); a returned error revalidates
      // nothing, so a refresh owed from an earlier rejected attempt runs now.
      const reached = noteServerReached()
      if ('error' in res) {
        if (reached) void safeRefresh()
        setCommitError(res.error)
        if (res.refused && res.refused.length > 0) {
          const byStore = new Map(view.settled.map((s) => [s.detachmentId, s]))
          setRefused(
            res.refused.map((r, i) => {
              const detachmentId = (r.index >= 0 ? payload[r.index]?.detachment_id : null) ?? r.detachmentId
              const s = detachmentId ? byStore.get(detachmentId) : undefined
              return {
                key: `${r.index}-${i}`,
                label: s ? `Row ${s.row}, ${s.storeName}` : 'A row',
                sentence: problemText(client.label)[r.problem] ?? PROBLEM_FALLBACK,
              }
            }),
          )
        }
        return
      }
      onImported(res.data, payload.map((r) => r.detachment_id))
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'sa-territories:import')
      // The call itself rejected: the write may have landed with only the response lost. One refresh re-reads the truth.
      setCommitError(actionFailureText(e, maybeDoneText('Import', 'saved')))
      if (!isSignedOutRejection(e)) void safeRefresh()
    } finally {
      setCommitting(false)
    }
  }

  return (
    <div
      // tap-ok: full-screen backdrop, click-anywhere-to-close, not a discrete tap target
      className="fixed inset-0 z-[2000] flex items-center justify-center bg-black/40 p-4"
      onClick={() => {
        if (!busy) onClose()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="import-dialog"
        className="max-h-[85dvh] w-full max-w-3xl overflow-y-auto rounded-lg bg-white p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id={titleId} className="text-base font-semibold text-gray-900">
          Import moves into &quot;{proposalName}&quot;
        </h3>
        <p className="mt-1 text-xs text-gray-600">
          A .csv or .xlsx with {client.hasStoreCodes ? 'a store code or store name column' : 'a store name column'} and an SA name column. Nothing is saved until you add the moves below.
        </p>

        <label className="mt-3 flex flex-col text-xs text-gray-600">
          File
          <input
            type="file"
            accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            onChange={(e) => void onFile(e)}
            disabled={busy}
            className={cn(TAP_ALWAYS, 'block text-sm text-gray-900')}
          />
        </label>
        {reading ? (
          <p role="status" className="mt-2 text-sm text-gray-700">
            Reading the file…
          </p>
        ) : null}
        {readError ? (
          <p role="alert" className="mt-2 text-sm text-red-700" data-testid="import-read-error">
            {readError}
          </p>
        ) : null}

        {view && preview ? (
          <div className="mt-4 space-y-4" data-testid="import-preview">
            <p className="text-sm text-gray-800">{plural(preview.totalRows, 'row', 'rows')} in the file.</p>

            <section aria-labelledby={`${titleId}-matched`}>
              <h4 id={`${titleId}-matched`} className="text-sm font-semibold text-gray-900">
                Matched ({view.settled.length})
              </h4>
              {view.settled.length === 0 ? (
                <p className="text-sm text-gray-600">Nothing matched yet.</p>
              ) : (
                <ul className="mt-1 divide-y divide-gray-100 text-sm" data-testid="import-matched">
                  {view.settled.map((s) => (
                    <li key={s.row} className="flex flex-wrap items-center gap-2 py-1" data-row={s.row}>
                      <span className="text-gray-800">
                        Row {s.row}: {s.storeName}
                        {s.storeCode ? ` (${s.storeCode})` : ''} → {s.saText}
                      </span>
                      {s.fromAttention ? (
                        <button type="button" onClick={() => reopen(s.row)} disabled={busy} className={cn(BTN, 'px-2 text-xs')}>
                          Change row {s.row}
                        </button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section aria-labelledby={`${titleId}-attention`}>
              <h4 id={`${titleId}-attention`} className="text-sm font-semibold text-gray-900">
                Needs attention ({view.open.length})
              </h4>
              {view.open.length === 0 ? (
                <p className="text-sm text-gray-600">Nothing needs a decision.</p>
              ) : (
                <>
                  <p className="text-xs text-gray-600">Rows you leave unresolved are left out of the import.</p>
                  <ul className="mt-1 space-y-2" data-testid="import-attention">
                    {view.open.map((a) => (
                      <AttentionItem
                        key={a.row}
                        a={a}
                        decision={decisions[a.row]}
                        sas={sas}
                        disabled={busy}
                        canCreateEmployee={canCreateEmployee}
                        onStore={(id) => setStoreChoice(a.row, id)}
                        onSa={(v) => setSaChoice(a, v)}
                      />
                    ))}
                  </ul>
                </>
              )}
            </section>

            {view.covered.length > 0 ? (
              <section aria-labelledby={`${titleId}-covered`}>
                <h4 id={`${titleId}-covered`} className="text-sm font-semibold text-gray-900">
                  Already covered ({view.covered.length})
                </h4>
                <p className="text-xs text-gray-600">These rows name the SA who already covers the store, so nothing is added.</p>
                <ul className="mt-1 divide-y divide-gray-100 text-sm" data-testid="import-covered">
                  {view.covered.map((s) => (
                    <li key={s.row} className="flex flex-wrap items-center gap-2 py-1" data-row={s.row}>
                      <span className="text-gray-800">
                        Row {s.row}: {s.storeName}
                        {s.storeCode ? ` (${s.storeCode})` : ''} → {s.saText}
                      </span>
                      <button type="button" onClick={() => reopen(s.row)} disabled={busy} className={cn(BTN, 'px-2 text-xs')}>
                        Change row {s.row}
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            <section aria-labelledby={`${titleId}-rejected`}>
              <h4 id={`${titleId}-rejected`} className="text-sm font-semibold text-gray-900">
                Rejected ({preview.rejected.length})
              </h4>
              {preview.rejected.length === 0 ? (
                <p className="text-sm text-gray-600">No rows were rejected.</p>
              ) : (
                <ul className="mt-1 divide-y divide-gray-100 text-sm" data-testid="import-rejected">
                  {preview.rejected.map((r) => (
                    <RejectedItem key={r.row} r={r} />
                  ))}
                </ul>
              )}
            </section>

            {view.open.length > 0 ? (
              <p className="text-sm text-amber-900" data-testid="import-excluded">
                {plural(view.open.length, 'row', 'rows')} left unresolved and excluded.
              </p>
            ) : null}
            {skippedRepeats > 0 ? (
              <p className="text-sm text-amber-900" data-testid="import-repeats">
                {plural(skippedRepeats, 'row repeats', 'rows repeat')} a store that is already in the list, so only the first is added.
              </p>
            ) : null}
          </div>
        ) : null}

        {commitError ? (
          <div role="alert" className="mt-3 text-sm text-red-700" data-testid="import-error">
            <p>{commitError}</p>
            {refused ? (
              <ul className="mt-1 list-disc pl-5" data-testid="import-refused">
                {refused.map((r) => (
                  <li key={r.key}>
                    {r.label}: {r.sentence}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className={BTN}>
            Cancel
          </button>
          {view ? (
            <button type="button" onClick={() => void commit()} disabled={busy || payload.length === 0} className={PRIMARY}>
              {committing ? 'Adding…' : `Add ${plural(payload.length, 'move', 'moves')} to ${proposalName}`}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}

function RejectedItem({ r }: { r: ImportRejectedRow }) {
  return (
    <li className="py-1 text-gray-800" data-row={r.row}>
      Row {r.row}: {storeText(r)}
      {r.rawSaName ? ` → ${r.rawSaName}` : ''} <span className="text-red-800">({r.reason})</span>
    </li>
  )
}

function AttentionItem({
  a,
  decision,
  sas,
  disabled,
  canCreateEmployee,
  onStore,
  onSa,
}: {
  a: ImportAttentionRow
  decision: ImportDecisions[number] | undefined
  sas: readonly ImportDialogSa[]
  disabled: boolean
  canCreateEmployee: boolean
  onStore: (detachmentId: string) => void
  onSa: (value: string) => void
}) {
  const needsStore = a.store === null
  const needsSa = a.saCandidates.length !== 1
  const possible = new Set(a.saCandidates.map((s) => s.employeeId))
  const orderedSas = [...sas.filter((s) => possible.has(s.employeeId)), ...sas.filter((s) => !possible.has(s.employeeId))]
  const saValue = decision?.sa ? ('employeeId' in decision.sa ? decision.sa.employeeId : LABEL_CHOICE) : ''
  return (
    <li className="rounded border border-amber-200 bg-amber-50 p-2 text-sm" data-testid="attention-row" data-row={a.row}>
      <p className="text-gray-900">
        Row {a.row}: {storeText(a)} → {a.rawSaName}
      </p>
      <div className="mt-1 flex flex-wrap items-end gap-3">
        {needsStore ? (
          <label className="flex flex-col text-xs text-gray-700">
            Which store is this?
            <select
              aria-label={`Store for row ${a.row}`}
              value={decision?.detachmentId ?? ''}
              onChange={(e) => onStore(e.target.value)}
              disabled={disabled}
              className={SELECT}
            >
              <option value="">Choose a store…</option>
              {a.storeCandidates.map((c) => (
                <option key={c.detachmentId} value={c.detachmentId} disabled={c.blockedReason !== null}>
                  {c.name}
                  {c.storeCode ? ` (${c.storeCode})` : ''}
                  {c.blockedReason ? ` - ${c.blockedReason}` : ''}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <p className="text-xs text-gray-700">Store: {a.store?.name}</p>
        )}
        {needsSa ? (
          <label className="flex flex-col text-xs text-gray-700">
            {a.issues.includes('sa_ambiguous') ? 'Several SAs share this name. Which one?' : 'This SA is not in the app. Pick one or use a label.'}
            <select
              aria-label={`SA for row ${a.row}`}
              value={saValue}
              onChange={(e) => onSa(e.target.value)}
              disabled={disabled}
              className={SELECT}
            >
              <option value="">Choose an SA…</option>
              {a.suggestedLabel ? <option value={LABEL_CHOICE}>{`Use label "${a.suggestedLabel}" (not in the app yet)`}</option> : null}
              {orderedSas.map((s) => (
                <option key={s.employeeId} value={s.employeeId}>
                  {s.name}
                  {possible.has(s.employeeId) ? ' (same name)' : ''}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <p className="text-xs text-gray-700">SA: {a.saCandidates[0]?.name}</p>
        )}
      </div>
      {a.issues.includes('sa_unknown') ? (
        <p className="mt-1" data-testid="attention-create-employee">
          <NotInAppNote canCreate={canCreateEmployee} />
        </p>
      ) : null}
    </li>
  )
}
