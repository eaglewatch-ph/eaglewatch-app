'use client'
// "Import Client IDs" (spec §4.6, §5). idle -> mapping -> preview -> done. The file lives only in component state (h11)
// and is re-sent with every mapping/sheet change and after a stale commit: parsing and matching stay on the server, so
// the SheetJS reader never ships to the browser and the preview always reflects fresh database state. Deselects,
// overwrite ticks and manual mappings recompute locally with the pure buildImportPreview (no server call).
import { useMemo, useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import SearchableSelect from '@/components/SearchableSelect'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import {
  buildImportPreview,
  type ColumnMapping, type GridCell, type PreviewDecisions, type PreviewRow,
} from '@/lib/clients/client-id-import'
import { previewClientIdImport, commitClientIdImport, type PreviewPayload } from './actions'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type Step = 'idle' | 'mapping' | 'preview' | 'done'
type Done = { updated: number; groupsCreated: number; groupsAssigned: number; auditFailed: boolean }

const COMPANIES_HREF = '/dashboard/admin/clients/companies'
const GROUPS_HREF = '/dashboard/admin/clients/companies/groups'
const STALE_BANNER = 'Something changed since you loaded this; review the updated preview.'
const NO_DECISIONS: PreviewDecisions = { mapped: {}, include: {} }

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
const cellText = (c: GridCell): string => (c == null ? '' : typeof c === 'object' ? '(formula, no saved value)' : String(c))

const BUTTON = cn(TAP_MD, 'rounded-md px-4 py-2 text-sm font-medium disabled:opacity-50')
const PRIMARY = cn(BUTTON, 'bg-blue-600 text-white hover:bg-blue-700')
const SECONDARY = cn(BUTTON, 'border border-gray-300 bg-white text-gray-700 hover:bg-gray-50')
const LINK_BUTTON = cn(TAP_MD, 'text-sm text-blue-600 hover:text-blue-800 hover:underline')
const SELECT = cn(TAP_SELECT_MD, 'w-full rounded-md border border-gray-300 bg-white px-2 text-base md:text-sm')
const TH = 'px-2 py-1.5 text-left text-xs font-medium text-gray-500'
const TD = 'px-2 py-1.5 align-top text-sm text-gray-800'

export default function ImportClientIdsClient() {
  const safeRefresh = useSafeRefresh()
  const [step, setStep] = useState<Step>('idle')
  const [file, setFile] = useState<File | null>(null)
  const [payload, setPayload] = useState<PreviewPayload | null>(null)
  const [decisions, setDecisions] = useState<PreviewDecisions>(NO_DECISIONS)
  const [ack, setAck] = useState(false)
  const [banner, setBanner] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // The sheet list of a failed read (R3-B1): while set, the sheet picker is shown beside the error so another sheet can be chosen.
  const [sheetError, setSheetError] = useState<{ sheets: string[]; sheet: string } | null>(null)
  const [done, setDone] = useState<Done | null>(null)
  const [isPending, startTransition] = useTransition()
  // Bumped by "start over": a preview that resolves after it belongs to a file the admin has dropped and is ignored
  // (applying it would leave the page on a step with no file: a blank page).
  const runGen = useRef(0)

  /** Every server call runs here: a rejection becomes fixed text + a breadcrumb, never the exception's text. */
  async function guarded(label: 'preview' | 'commit', failText: string, fn: () => Promise<void>) {
    try {
      await fn()
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', `client-ids-import:${label}`)
      setError(actionFailureText(e, failText))
      // The commit may have landed with only the response lost. Awaited inside the transition (`isPending` is the only lock on the controls); the
      // preview, the decisions and the file live in component state, so the refresh costs the admin nothing, and an unreachable server says so.
      if (label === 'commit' && !isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    }
  }

  async function runPreview(next: { file: File; mapping?: ColumnMapping; sheet?: string }, staleBanner = false) {
    const fd = new FormData()
    fd.set('file', next.file)
    if (next.mapping) fd.set('mapping', JSON.stringify(next.mapping))
    if (next.sheet) fd.set('sheet', next.sheet)
    const gen = runGen.current
    const res = await previewClientIdImport(fd)
    if (gen !== runGen.current) return
    if ('message' in res) { setError(res.message); return }
    if ('error' in res) {
      setError(res.error)
      // Multi-sheet workbook only: a single sheet has nothing to pick.
      setSheetError(!staleBanner && 'sheets' in res && res.sheets && res.sheets.length > 1 && res.sheet !== undefined ? { sheets: res.sheets, sheet: res.sheet } : null)
      return
    }
    setSheetError(null)
    setPayload(res.data)
    setDecisions(NO_DECISIONS)
    setAck(false)
    setBanner(staleBanner ? STALE_BANNER : null)
    // Every upload and every column/sheet change lands on the MAPPING step with its sample rows, so a wrong guess is
    // visible (spec §5.1); only the explicit "Show preview" button (enabled once Company name and Client ID are mapped)
    // moves on. A stale re-preview after commit returns straight to the preview the admin was already reviewing.
    setStep(staleBanner ? 'preview' : 'mapping')
  }

  function preview(next: { file: File; mapping?: ColumnMapping; sheet?: string }) {
    setError(null)
    startTransition(() => guarded('preview', 'Could not read the file. Try again.', () => runPreview(next)))
  }

  function onPickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const picked = e.target.files?.[0]
    // Cleared after every pick, so choosing the SAME file again (a retry after a failed read) still fires a change.
    e.target.value = ''
    if (!picked) return
    setFile(picked)
    preview({ file: picked })
  }

  // Local recompute (pure, no server): deselects, overwrite ticks and manual mappings.
  const view = useMemo(() => payload
    ? buildImportPreview({
        rows: payload.parsed.rows, ignoredBlank: payload.parsed.ignoredBlank, clients: payload.clients, groups: payload.groups, decisions,
      })
    : null, [payload, decisions])
  const clientOptions = useMemo(() => (payload?.clients ?? []).map((c) => ({
    value: c.id, label: c.name, hint: c.client_number != null ? `Client ID ${c.client_number}` : undefined,
  })), [payload])

  // Any change to the plan changes how many rows are skipped, so the acknowledgement is asked for again.
  function changeDecisions(fn: (d: PreviewDecisions) => PreviewDecisions) {
    setDecisions(fn)
    setAck(false)
  }
  function setInclude(rowNumbers: number[], on: boolean) {
    changeDecisions((d) => ({ ...d, include: { ...d.include, ...Object.fromEntries(rowNumbers.map((n) => [n, on])) } }))
  }
  function mapRow(rowNumber: number, clientId: string) {
    if (clientId) changeDecisions((d) => ({ ...d, mapped: { ...d.mapped, [rowNumber]: clientId } }))
  }

  function confirm() {
    if (!view || !file || !payload) return
    setError(null)
    const rows = view.plan
    startTransition(() => guarded('commit', maybeDoneText('Import', 'applied'), async () => {
      const res = await commitClientIdImport({ rows })
      // The server answered. An ok commit revalidates its routes; a rate-limit / stale / error result wrote nothing and revalidated nothing, so a
      // refresh owed by an earlier rejected commit (it may have landed) runs here, before every early return below (the stale re-preview included).
      const refreshOwed = noteServerReached()
      if (refreshOwed && ('message' in res || 'error' in res)) void safeRefresh()
      if ('message' in res) { setError(res.message); return }
      if ('error' in res) {
        if (res.stale) {
          // Nothing was written: re-run the preview with the in-memory file and say why the picture changed.
          await guarded('preview', 'Could not refresh the preview. Reload the page and start again.',
            () => runPreview({ file, mapping: payload.mapping, sheet: payload.sheet }, true))
          return
        }
        setError(res.error)
        return
      }
      setDone({ updated: res.updated, groupsCreated: res.groupsCreated, groupsAssigned: res.groupsAssigned, auditFailed: res.auditFailed })
      setStep('done')
    }))
  }

  function startOver() {
    runGen.current++
    setStep('idle'); setFile(null); setPayload(null); setDecisions(NO_DECISIONS); setAck(false)
    setBanner(null); setError(null); setSheetError(null); setDone(null)
  }

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold text-gray-900">Import Client IDs</h1>
        <p className="text-sm text-gray-500">
          Export your client list from the old system; we match companies by name and never create new ones. You&apos;ll
          see every change before anything is saved.
        </p>
      </div>

      {banner && step === 'preview' && (
        <p role="status" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">{banner}</p>
      )}
      {error && <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

      {sheetError && file && step !== 'preview' && step !== 'done' && (
        <SheetErrorPicker
          sheets={sheetError.sheets} sheet={sheetError.sheet} file={file} pending={isPending}
          onSheet={(sheet) => preview({ file, sheet })} onOtherFile={startOver}
        />
      )}

      {step === 'idle' && !sheetError && (
        <div className="max-w-lg space-y-2 rounded-lg border border-gray-200 bg-white p-4">
          <label htmlFor="client-ids-file" className="block text-sm font-medium text-gray-700">File</label>
          <input
            id="client-ids-file" type="file" accept=".csv,.xlsx" disabled={isPending} onChange={onPickFile}
            className={cn(TAP_MD, 'block w-full text-sm')}
          />
          <p className="text-xs text-gray-500">
            .csv or .xlsx, up to 5 MB and 1,000 rows. A blank Client ID cell means no change; nothing is ever cleared.
          </p>
          {isPending && <p className="text-sm text-gray-500">Reading the file…</p>}
        </div>
      )}

      {step === 'mapping' && payload && file && !sheetError && (
        <MappingStep
          payload={payload} file={file} pending={isPending}
          onMapping={(mapping) => preview({ file, mapping, sheet: payload.sheet })}
          onSheet={(sheet) => preview({ file, sheet })}
          onShow={() => setStep('preview')}
          onOtherFile={startOver}
        />
      )}

      {step === 'preview' && payload && view && (
        <PreviewStep
          view={view} clientOptions={clientOptions} ack={ack} pending={isPending}
          onChangeColumns={() => { setBanner(null); setStep('mapping') }}
          onInclude={setInclude} onMap={mapRow} onAck={setAck} onConfirm={confirm}
        />
      )}

      {step === 'done' && done && (
        <div className="space-y-3 rounded-lg border border-green-200 bg-green-50 p-4">
          <p className="text-base font-medium text-green-900">
            {plural(done.updated, 'company', 'companies')} updated, {plural(done.groupsCreated, 'group', 'groups')} created
          </p>
          {done.groupsAssigned > 0 && (
            <p className="text-sm text-green-800">{plural(done.groupsAssigned, 'company was', 'companies were')} placed in a group.</p>
          )}
          {done.auditFailed && (
            <p role="alert" className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              Imported, but the audit record could not be saved. Keep the pre-import snapshot.
            </p>
          )}
          <div className="flex flex-wrap gap-3">
            <Link href={COMPANIES_HREF} className={cn(PRIMARY, 'inline-flex items-center')}>Companies</Link>
            <Link href={GROUPS_HREF} className={cn(SECONDARY, 'inline-flex items-center')}>Client Groups</Link>
            <button type="button" onClick={startOver} className={SECONDARY}>Import another file</button>
          </div>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Sheet picker for a failed read
// ---------------------------------------------------------------------------

// Shown beside the error when no sheet of a workbook could be read (or the chosen one failed): choosing a sheet re-reads
// the same file with it, exactly like the picker on the mapping step.
function SheetErrorPicker({ sheets, sheet, file, pending, onSheet, onOtherFile }: {
  sheets: string[]; sheet: string; file: File; pending: boolean; onSheet: (sheet: string) => void; onOtherFile: () => void
}) {
  return (
    <div className="space-y-3 rounded-lg border border-gray-200 bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-gray-600"><span className="font-medium">{file.name}</span></p>
        <button type="button" onClick={onOtherFile} disabled={pending} className={cn(LINK_BUTTON, 'disabled:opacity-50')}>Choose a different file</button>
      </div>
      <div className="max-w-xs">
        <label htmlFor="client-ids-sheet" className="text-sm font-medium text-gray-700">Sheet</label>
        <select
          id="client-ids-sheet" disabled={pending} value={sheet} onChange={(e) => onSheet(e.target.value)}
          className={cn(SELECT, 'mt-1')}
        >
          {sheets.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </div>
      {pending && <p className="text-sm text-gray-500">Reading the file…</p>}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------

function MappingStep({ payload, file, pending, onMapping, onSheet, onShow, onOtherFile }: {
  payload: PreviewPayload; file: File; pending: boolean
  onMapping: (m: ColumnMapping) => void; onSheet: (sheet: string) => void; onShow: () => void; onOtherFile: () => void
}) {
  const { headers, mapping } = payload
  const ready = mapping.name != null && mapping.clientNumber != null
  const field = (key: keyof ColumnMapping, id: string, label: string, required: boolean) => (
    <div className="min-w-[12rem] flex-1">
      <label htmlFor={id} className="text-sm font-medium text-gray-700">{label}</label>
      {required && <span aria-hidden="true" className="text-red-600"> *</span>}
      <select
        id={id} disabled={pending} value={mapping[key] == null ? '' : String(mapping[key])}
        onChange={(e) => onMapping({ ...mapping, [key]: e.target.value === '' ? null : Number(e.target.value) })}
        className={cn(SELECT, 'mt-1')}
      >
        <option value="">— not in file —</option>
        {headers.map((h, i) => <option key={i} value={String(i)}>{h || `Column ${i + 1}`}</option>)}
      </select>
    </div>
  )
  return (
    <div className="space-y-4 rounded-lg border border-gray-200 bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-gray-600">
          <span className="font-medium">{file.name}</span>
          <span className="mx-2 text-gray-300">|</span>
          <span>Header row: row {payload.headerRowIndex + 1}</span>
        </p>
        <button type="button" onClick={onOtherFile} disabled={pending} className={cn(LINK_BUTTON, 'disabled:opacity-50')}>Choose a different file</button>
      </div>
      {payload.sheets.length > 1 && (
        <div className="max-w-xs">
          <label htmlFor="client-ids-sheet" className="text-sm font-medium text-gray-700">Sheet</label>
          <select
            id="client-ids-sheet" disabled={pending} value={payload.sheet} onChange={(e) => onSheet(e.target.value)}
            className={cn(SELECT, 'mt-1')}
          >
            {payload.sheets.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
      )}
      <div className="flex flex-wrap gap-3">
        {field('name', 'client-ids-map-name', 'Company name', true)}
        {field('clientNumber', 'client-ids-map-number', 'Client ID', true)}
        {field('group', 'client-ids-map-group', 'Group', false)}
      </div>
      <div className="overflow-x-auto">
        <table data-testid="sample" className="min-w-full divide-y divide-gray-200 text-sm">
          <thead className="bg-gray-50">
            <tr>{headers.map((h, i) => <th key={i} className={TH}>{h || `Column ${i + 1}`}</th>)}</tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {payload.sample.map((cells, r) => (
              <tr key={r}>{headers.map((_, i) => <td key={i} className={TD}>{cellText(cells[i] ?? null)}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" disabled={!ready || pending} onClick={onShow} className={PRIMARY}>Show preview</button>
        {!ready && <p className="text-sm text-gray-500">Choose the Company name and Client ID columns to continue.</p>}
        {pending && <p className="text-sm text-gray-500">Reading the file…</p>}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

function Check({ checked, indeterminate, disabled, label, onChange }: {
  checked: boolean; indeterminate?: boolean; disabled?: boolean; label: string; onChange: (on: boolean) => void
}) {
  return (
    <label className={cn(TAP_ICON_MD, 'flex cursor-pointer items-center justify-center')}>
      {/* tap-ok: native checkbox — the wrapping <label> above is the 44x44 box and forwards the tap */}
      <input
        type="checkbox" aria-label={label} checked={checked} disabled={disabled}
        ref={(el) => { if (el) el.indeterminate = !!indeterminate }}
        onChange={(e) => onChange(e.target.checked)} className="h-4 w-4 rounded border-gray-300"
      />
    </label>
  )
}

const numberCell = (r: PreviewRow) =>
  r.newNumber != null ? `${r.currentNumber ?? '—'} → ${r.newNumber}` : r.currentNumber != null ? String(r.currentNumber) : '—'
const groupCell = (r: PreviewRow) =>
  r.group ? `${r.currentGroupName ?? '—'} → ${r.group.name}${r.group.kind === 'new' ? ' (new group)' : ''}` : r.currentGroupName ?? '—'

function Section({ title, count, open, children }: { title: string; count?: number; open?: boolean; children: React.ReactNode }) {
  return (
    <details open={open} className="rounded-lg border border-gray-200 bg-white">
      <summary className={cn(TAP_MD, 'flex cursor-pointer items-center px-4 text-sm font-medium text-gray-900')}>
        {count == null ? title : `${title} (${count})`}
      </summary>
      <div className="space-y-3 border-t border-gray-100 p-3">{children}</div>
    </details>
  )
}

function UpdateTable({ title, selectAll, rows, amber, onInclude }: {
  title: string; selectAll: string; rows: PreviewRow[]; amber: boolean; onInclude: (rowNumbers: number[], on: boolean) => void
}) {
  if (rows.length === 0) return null
  const on = rows.filter((r) => r.included).length
  return (
    <div className="space-y-1">
      <p className="text-xs text-gray-500">{amber ? 'Unticked by default: tick each one you want to change.' : 'Ticked by default.'}</p>
      <div className="overflow-x-auto">
        <table className="min-w-full text-sm">
          <thead>
            <tr className="border-b border-gray-200">
              <th className={cn(TH, 'w-10')}>
                <Check
                  checked={on === rows.length} indeterminate={on > 0 && on < rows.length} label={selectAll}
                  onChange={(next) => onInclude(rows.map((r) => r.rowNumber), next)}
                />
              </th>
              <th className={TH}>{title}</th>
              <th className={TH}>Client ID</th>
              <th className={TH}>Group</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.rowNumber} className={cn('border-b', amber ? 'bg-amber-50 border-amber-200' : 'border-gray-100')}>
                <td className={TD}>
                  {/* The row number tells apart two file rows with the same company name. */}
                  <Check checked={r.included} label={`Include row ${r.rowNumber}, ${r.fileName}`} onChange={(next) => onInclude([r.rowNumber], next)} />
                </td>
                <td className={TD}>
                  <span className="font-medium">{r.fileName}</span>
                  {r.clientName && r.clientName !== r.fileName && <span className="block text-xs text-gray-500">matched to {r.clientName}</span>}
                  <span className="block text-xs text-gray-400">Row {r.rowNumber}</span>
                </td>
                <td className={cn(TD, 'whitespace-nowrap')}>{numberCell(r)}</td>
                <td className={TD}>{groupCell(r)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function ListTable({ rows, children }: { rows: PreviewRow[]; children?: (r: PreviewRow) => React.ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="min-w-full text-sm">
        <tbody>
          {rows.map((r) => (
            <tr key={r.rowNumber} className="border-b border-gray-100">
              <td className={TD}>
                <span className="font-medium">{r.fileName || '(no name)'}</span>
                <span className="block text-xs text-gray-400">Row {r.rowNumber}</span>
              </td>
              <td className={TD}>{children?.(r) ?? r.reason}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function PreviewStep({ view, clientOptions, ack, pending, onChangeColumns, onInclude, onMap, onAck, onConfirm }: {
  view: ReturnType<typeof buildImportPreview>
  clientOptions: { value: string; label: string; hint?: string }[]
  ack: boolean; pending: boolean
  onChangeColumns: () => void
  onInclude: (rowNumbers: number[], on: boolean) => void
  onMap: (rowNumber: number, clientId: string) => void
  onAck: (on: boolean) => void
  onConfirm: () => void
}) {
  const by = (status: PreviewRow['status']) => view.rows.filter((r) => r.status === status)
  const updates = by('update')
  const fills = updates.filter((r) => !r.overwrite)
  const changes = updates.filter((r) => r.overwrite)
  const upToDate = by('up-to-date')
  const needsMapping = view.rows.filter((r) => r.status === 'unmatched' || r.status === 'ambiguous')
  const conflicts = by('conflict')
  const errors = by('error')
  const merged = by('merged')
  const n = view.counts.update
  const m = view.counts.skipped
  const canConfirm = n > 0 && (m === 0 || ack) && !pending

  // While a commit (or a stale re-preview) is in flight every control is off: the plan already sent is what gets
  // written, so the ticks, mappings and acknowledgement on screen must not change under it.
  return (
    <fieldset disabled={pending} className="m-0 min-w-0 space-y-3 border-0 p-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-gray-600">Nothing has been written yet.</p>
        <button type="button" onClick={onChangeColumns} className={cn(LINK_BUTTON, 'disabled:opacity-50')}>Change columns</button>
      </div>

      <Section title="Will update" count={updates.length} open>
        {updates.length === 0 && <p className="text-sm text-gray-500">No company would change.</p>}
        <UpdateTable title="Fills blank values" selectAll="Select all rows that fill blank values" rows={fills} amber={false} onInclude={onInclude} />
        <UpdateTable title="Replaces an existing value" selectAll="Select all rows that replace an existing value" rows={changes} amber onInclude={onInclude} />
      </Section>

      {upToDate.length > 0 && (
        <Section title="Already up to date" count={upToDate.length}>
          <ListTable rows={upToDate}>{(r) => `${r.clientName ?? ''}${r.currentNumber != null ? ` (Client ID ${r.currentNumber})` : ''}`}</ListTable>
        </Section>
      )}

      {view.newGroups.length > 0 && (
        <Section title="New groups to create" count={view.newGroups.length} open>
          <ul data-testid="new-groups" className="space-y-1 text-sm text-gray-800">
            {view.newGroups.map((g) => (
              <li key={g.name}><span className="font-medium">{g.name}</span> — {plural(g.companies, 'company', 'companies')}</li>
            ))}
          </ul>
        </Section>
      )}

      {needsMapping.length > 0 && (
        <Section title="Unmatched" count={needsMapping.length} open>
          <p className="text-xs text-gray-500">Not matched to a company. Map a row to an existing company, or it is skipped. Nothing is created.</p>
          <ListTable rows={needsMapping}>
            {(r) => (
              <div className="space-y-2">
                {r.reason && <p className="text-xs text-gray-500">{r.reason}</p>}
                {r.suggestions.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-gray-500">Similar:</span>
                    {r.suggestions.map((s) => (
                      <button
                        key={s.clientId} type="button" onClick={() => onMap(r.rowNumber, s.clientId)}
                        className={cn(TAP_MD, 'rounded-md border border-gray-300 px-2 py-0.5 text-xs text-gray-700 hover:bg-gray-50')}
                      >
                        {s.name}
                      </button>
                    ))}
                  </div>
                )}
                <div className="max-w-xs">
                  <SearchableSelect
                    value="" onChange={(v) => onMap(r.rowNumber, v)} options={clientOptions}
                    placeholder="Map to…" ariaLabel={`Map ${r.fileName} to a company`}
                  />
                </div>
              </div>
            )}
          </ListTable>
        </Section>
      )}

      {conflicts.length > 0 && (
        <Section title="Conflicts" count={conflicts.length} open>
          <p className="text-xs text-gray-500">These rows are held back; the rest can still be applied.</p>
          <ListTable rows={conflicts} />
        </Section>
      )}

      {errors.length > 0 && (
        <Section title="Rows with problems" count={errors.length} open>
          <ListTable rows={errors} />
        </Section>
      )}

      {merged.length > 0 && (
        <Section title="Duplicate rows merged" count={merged.length}>
          <ListTable rows={merged} />
        </Section>
      )}

      {view.counts.ignoredBlank > 0 && (
        <p className="text-xs text-gray-500">{plural(view.counts.ignoredBlank, 'row', 'rows')} with no company name {view.counts.ignoredBlank === 1 ? 'was' : 'were'} ignored.</p>
      )}

      <div data-testid="import-footer" className="space-y-2 rounded-lg border border-gray-200 bg-white p-4">
        <p className="text-sm font-medium text-gray-900">
          Apply {plural(n, 'change', 'changes')} in one step. {plural(m, 'row', 'rows')} will be skipped.
        </p>
        {m > 0 && (
          <label className={cn(TAP_MD, 'flex items-center gap-2 text-sm text-gray-700')}>
            {/* tap-ok: native checkbox — the wrapping <label> carries TAP_MD and forwards the tap */}
            <input type="checkbox" checked={ack} onChange={(e) => onAck(e.target.checked)} className="h-4 w-4 rounded border-gray-300" />
            <span>I understand that {plural(m, 'row', 'rows')} will be skipped.</span>
          </label>
        )}
        <button type="button" disabled={!canConfirm} onClick={onConfirm} className={PRIMARY}>
          {pending ? 'Importing…' : `Confirm import (${n})`}
        </button>
      </div>
    </fieldset>
  )
}
