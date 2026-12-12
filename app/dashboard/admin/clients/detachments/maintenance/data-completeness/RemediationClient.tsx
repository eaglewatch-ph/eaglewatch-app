'use client'

import { useEffect, useId, useMemo, useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import {
  REMEDIATION_FIELDS, fieldByKey, hasInvalidClientEmails, invalidEmails, missingFieldsFor, parseEmailList,
  siblingRecipientUnion,
  type RemediationField, type RemediationFieldKey, type RemediationRow, type RemediationPatch,
} from '@/lib/detachments/remediation'
import { type StoreRemediationRow } from '@/lib/stores/remediation'

import { formatTimestampDatePHT } from '@/lib/datetime/pht'
import { PhtDate } from '@/components/datetime/PhtDate'
import { useToday } from '@/lib/datetime/today-context'
import { patchDetachmentFields, bulkPatchDetachmentFields, sendTestIncidentEmail, confirmDtrFilingStart } from './actions'
import { ImportDialog } from './ImportDialog'
import { FieldHistoryPopover } from './FieldHistoryPopover'
import { setDetachmentCoordinates } from '../../geocode-actions'
import { useRowSelection } from '@/components/admin/bulk/useRowSelection'
import { useFocusTrap } from '@/lib/use-focus-trap'
import StoresRemediationClient from './StoresRemediationClient'
import { CoordinatePickerMiniDynamic } from '../../map/CoordinatePickerMini.dynamic'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

type Props = {
  activeRows: RemediationRow[]
  terminatedRows: RemediationRow[]
  clientNames: Record<string, string>
  initialTab?: RemediationFieldKey
  initialSurface?: 'detachments' | 'stores'
  storeRows: StoreRemediationRow[]
}

const PER_PAGE_DEFAULT = 25

function toRowMap(activeRows: RemediationRow[], terminatedRows: RemediationRow[]): Record<string, RemediationRow> {
  const m: Record<string, RemediationRow> = {}
  for (const r of [...activeRows, ...terminatedRows]) m[r.id] = r
  return m
}
const DETACH_FORM = (id: string) => `/dashboard/admin/clients/detachments/${id}`

export default function RemediationClient({ activeRows, terminatedRows, clientNames, initialTab, initialSurface, storeRows }: Props) {
  const [surface, setSurface] = useState<'detachments' | 'stores'>(initialSurface ?? 'detachments')
  // Local, mutable copy so a saved row drops out of its tab optimistically.
  const [rows, setRows] = useState<Record<string, RemediationRow>>(() => toRowMap(activeRows, terminatedRows))
  // router.refresh() delivers NEW prop arrays: adopt them (adjust state while rendering, not in an
  // effect) so the table converges on server truth after any refresh, e.g. an import whose response
  // was lost after some rows landed. Optimistic applyLocal edits still show instantly in between.
  const [seed, setSeed] = useState({ activeRows, terminatedRows })
  if (seed.activeRows !== activeRows || seed.terminatedRows !== terminatedRows) {
    setSeed({ activeRows, terminatedRows })
    setRows(toRowMap(activeRows, terminatedRows))
  }
  const allRows = useMemo(() => Object.values(rows), [rows])

  const [viewMode, setViewMode] = useState<'field' | 'site'>('field')
  const [activeTab, setActiveTab] = useState<RemediationFieldKey>(initialTab ?? 'client_email_recipients')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [perPage, setPerPage] = useState(PER_PAGE_DEFAULT)
  const [bulkDialogOpen, setBulkDialogOpen] = useState(false)
  const [importDialogOpen, setImportDialogOpen] = useState(false)

  const field = fieldByKey(activeTab)!

  // Bulk is only meaningful for editable, non-per-site fields. Attendance
  // filing start is per-site by nature (each site went live on its own day), so
  // it gets bulk-CONFIRM instead of bulk-set — see confirmDtrFilingStart.
  const bulkEligible = field.editor !== 'link-out'
    && field.key !== 'address_1' && field.key !== 'dtr_filing_start_date'
  const confirmEligible = field.key === 'dtr_filing_start_date'
  const [confirming, setConfirming] = useState(false)
  const [confirmMsg, setConfirmMsg] = useState<string | null>(null)

  // Rows missing the active field, scoped + searched + (for CI emails) urgent-first.
  const matching = useMemo(() => {
    const scoped = allRows.filter((r) =>
      (field.scope === 'active' ? (r.status === 'operational' || r.status === 'single_post') : r.status === 'terminated')
      && field.isMissing(r))
    const q = search.trim().toLowerCase()
    const searched = q
      ? scoped.filter((r) =>
          r.name.toLowerCase().includes(q)
          || (r.client_id ? (clientNames[r.client_id] ?? '').toLowerCase().includes(q) : false))
      : scoped
    if (field.key === 'client_email_recipients') {
      return [...searched].sort((a, b) => b.incidentCount - a.incidentCount || a.name.localeCompare(b.name))
    }
    return [...searched].sort((a, b) => a.name.localeCompare(b.name))
  }, [allRows, field, search, clientNames])

  const total = matching.length
  const pageRows = matching.slice((page - 1) * perPage, page * perPage)

  // Selection: scoped to ALL matching rows across all pages — auto-resets on tab/search/row-dropout.
  const matchingIds = useMemo(() => matching.map((r) => r.id), [matching])
  const sel = useRowSelection(matchingIds)

  // Per-field count badges (unfiltered).
  const counts = useMemo(() => {
    const c: Record<string, number> = {}
    for (const f of REMEDIATION_FIELDS) {
      c[f.key] = allRows.filter((r) =>
        (f.scope === 'active' ? (r.status === 'operational' || r.status === 'single_post') : r.status === 'terminated')
        && f.isMissing(r)).length
    }
    return c
  }, [allRows])

  // Number of CI-email sites that already had an incident (the urgent subset).
  const urgentCount = useMemo(
    () => allRows.filter((r) =>
      (r.status === 'operational' || r.status === 'single_post')
      && (r.client_email_recipients?.length ?? 0) === 0 && r.incidentCount > 0).length,
    [allRows])

  // Unfiltered count of active sites with invalid email addresses (chip badge).
  const invalidCount = useMemo(
    () => allRows.filter((r) =>
      (r.status === 'operational' || r.status === 'single_post')
      && hasInvalidClientEmails(r)).length,
    [allRows])

  // Filtered list of active sites that inherit client-level CI recipients — own list
  // is empty but the client has a non-empty default (these are NOT "missing"; shown
  // as a muted informational section on the Client-emails tab).
  const inheritingRows = useMemo(() => {
    const active = allRows.filter((r) =>
      (r.status === 'operational' || r.status === 'single_post')
      && (r.client_email_recipients ?? []).length === 0
      && (r.client_default_recipients ?? []).length > 0)
    const q = search.trim().toLowerCase()
    const searched = q
      ? active.filter((r) =>
          r.name.toLowerCase().includes(q)
          || (r.client_id ? (clientNames[r.client_id] ?? '').toLowerCase().includes(q) : false))
      : active
    return [...searched].sort((a, b) => a.name.localeCompare(b.name))
  }, [allRows, search, clientNames])

  // Filtered list of active sites with invalid email addresses (red section).
  const invalidEmailRows = useMemo(() => {
    const active = allRows.filter((r) =>
      (r.status === 'operational' || r.status === 'single_post')
      && hasInvalidClientEmails(r))
    const q = search.trim().toLowerCase()
    const searched = q
      ? active.filter((r) =>
          r.name.toLowerCase().includes(q)
          || (r.client_id ? (clientNames[r.client_id] ?? '').toLowerCase().includes(q) : false))
      : active
    return [...searched].sort((a, b) => a.name.localeCompare(b.name))
  }, [allRows, search, clientNames])

  // By-site: active-only rows with ≥1 gap, sorted by gap count then name.
  const siteRows = useMemo(() => {
    const q = search.trim().toLowerCase()
    return allRows
      .filter((r) => r.status === 'operational' || r.status === 'single_post') // active-only
      .map((r) => ({ row: r, missing: missingFieldsFor(r) }))
      .filter((x) => x.missing.length > 0)
      .filter((x) => !q
        || x.row.name.toLowerCase().includes(q)
        || (x.row.client_id ? (clientNames[x.row.client_id] ?? '').toLowerCase().includes(q) : false))
      .sort((a, b) => b.missing.length - a.missing.length || a.row.name.localeCompare(b.row.name))
  }, [allRows, search, clientNames])

  // Keep the current page in range as rows drop out on save (optimistic removal)
  // or as search/tab/mode changes shrink the list — otherwise saving the last
  // rows on a page leaves the user on a now-empty page past the end (blank table,
  // no empty-state message). Snap back to the last page that still has rows.
  const pageCount = Math.max(1, Math.ceil((viewMode === 'field' ? total : siteRows.length) / perPage))
  useEffect(() => {
    if (page > pageCount) setPage(pageCount)
  }, [page, pageCount])

  function applyLocal(id: string, patch: RemediationPatch) {
    setRows((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } as RemediationRow }))
  }

  // Header select-all checkbox: indeterminate state via useEffect (idiomatic,
  // avoids the callback-ref churn that runs on every render).
  const headerCheckboxRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const el = headerCheckboxRef.current
    if (el) el.indeterminate = sel.someOnPageSelected && !sel.allOnPageSelected
  }, [sel.someOnPageSelected, sel.allOnPageSelected])

  const surfaceIsStores = surface === 'stores'

  return (
    <div>
      {/* Surface toggle — Detachments | Stores */}
      <div className="inline-flex rounded-lg border border-zinc-300 overflow-hidden mb-4">
        <button type="button" onClick={() => setSurface('detachments')}
          aria-pressed={surface === 'detachments'}
          className={cn(TAP_MD, `px-3 py-1.5 text-xs ${!surfaceIsStores ? 'bg-blue-600 text-white' : 'bg-white text-zinc-700'}`)}>
          Detachments
        </button>
        <button type="button" onClick={() => setSurface('stores')}
          aria-pressed={surface === 'stores'}
          className={cn(TAP_MD, `px-3 py-1.5 text-xs ${surfaceIsStores ? 'bg-blue-600 text-white' : 'bg-white text-zinc-700'}`)}>
          Stores
        </button>
      </div>

      {/* Stores surface */}
      {surfaceIsStores && (
        <StoresRemediationClient storeRows={storeRows} clientNames={clientNames} />
      )}

      {/* Detachments surface */}
      {!surfaceIsStores && <>

      {/* View toggle + Export */}
      <div className="flex items-center gap-2 mb-4">
        <div className="inline-flex rounded-lg border border-zinc-300 overflow-hidden">
          <button type="button" onClick={() => { setViewMode('field'); setPage(1) }}
            className={cn(TAP_MD, `px-3 py-1.5 text-xs ${viewMode === 'field' ? 'bg-blue-600 text-white' : 'bg-white text-zinc-700'}`)}>
            By field
          </button>
          <button type="button" onClick={() => { setViewMode('site'); setPage(1) }}
            className={cn(TAP_MD, `px-3 py-1.5 text-xs ${viewMode === 'site' ? 'bg-blue-600 text-white' : 'bg-white text-zinc-700'}`)}>
            By site
          </button>
        </div>
        <a href="/api/export/detachment-remediation"
          className={cn(TAP_MD, 'inline-flex items-center text-xs px-3 py-1.5 border border-zinc-300 rounded-lg text-zinc-700 hover:bg-zinc-50')}>
          Export CSV
        </a>
        <button
          type="button"
          onClick={() => setImportDialogOpen(true)}
          className={cn(TAP_MD, 'text-xs px-3 py-1.5 border border-zinc-300 rounded-lg text-zinc-700 hover:bg-zinc-50')}
        >
          Import from spreadsheet
        </button>
      </div>

      {/* KPI chips — field mode only */}
      {viewMode === 'field' && (
        <div className="flex flex-wrap gap-2 mb-4">
          {REMEDIATION_FIELDS.filter((f) => counts[f.key] > 0).map((f) => (
            <button key={f.key} type="button"
              onClick={() => { setActiveTab(f.key); setPage(1) }}
              aria-pressed={activeTab === f.key}
              className={cn(TAP_MD, `rounded-lg border px-3 py-1.5 text-xs font-medium ${activeTab === f.key ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-zinc-700 border-zinc-300'}`)}>
              {f.label}: {counts[f.key]}
              {f.key === 'client_email_recipients' && urgentCount > 0 && (
                <span className={`ml-1 ${activeTab === f.key ? 'text-rose-200' : 'text-rose-600'}`}>({urgentCount} w/ incidents)</span>
              )}
              {f.key === 'client_email_recipients' && invalidCount > 0 && (
                <span className={`ml-1 ${activeTab === f.key ? 'text-rose-200' : 'text-rose-600'}`}>({invalidCount} invalid)</span>
              )}
            </button>
          ))}
        </div>
      )}

      {/* Clarify the Detachment-email vs Client-recipients distinction on this tab. */}
      {viewMode === 'field' && activeTab === 'email' && (
        <p className="text-xs text-zinc-500 mb-3">
          This is each detachment&apos;s <strong>own</strong> email address — distinct from the Client Email Recipients who receive Critical Incident notices.
        </p>
      )}

      {/* Search — visible in both modes */}
      <input
        type="search" value={search}
        onChange={(e) => { setSearch(e.target.value); setPage(1) }}
        placeholder="Search by detachment or company…"
        className={cn(TAP_MD, 'w-full sm:w-80 mb-3 border border-zinc-300 rounded-lg px-3 py-2 text-base md:text-sm')} />

      {/* Invalid-email red section — only on client_email_recipients by-field tab.
          No checkboxes here: these rows need individual format fixes, not bulk-set. */}
      {viewMode === 'field' && activeTab === 'client_email_recipients' && invalidEmailRows.length > 0 && (
        <div className="border border-rose-300 bg-rose-50 rounded p-3 mb-4">
          <p className="text-sm font-medium text-rose-700 mb-2">
            ⚠ {invalidEmailRows.length} active site{invalidEmailRows.length > 1 ? 's' : ''} have an invalid email address (missing &ldquo;@&rdquo;) — fix the format below.
          </p>
          <table className="w-full text-sm border border-rose-200 rounded bg-white">
            <thead className="bg-rose-100">
              <tr>
                <th className="text-left px-3 py-2 text-rose-800">Detachment</th>
                <th className="text-left px-3 py-2 text-rose-800">Company</th>
                <th className="text-left px-3 py-2 w-1/2 text-rose-800">Client email recipients</th>
              </tr>
            </thead>
            <tbody>
              {invalidEmailRows.map((r) => (
                <tr key={r.id} className="border-t border-rose-200 align-top">
                  <td className="px-3 py-2">
                    <Link href={DETACH_FORM(r.id)} className={cn(TAP_MD, 'inline-flex items-center md:inline text-blue-700 underline')}>{r.name}</Link>
                  </td>
                  <td className="px-3 py-2 text-zinc-600">
                    {r.client_id ? (clientNames[r.client_id] ?? '—') : '—'}
                  </td>
                  <td className="px-3 py-2">
                    <FieldEditor field={fieldByKey('client_email_recipients')!} row={r} onSaved={applyLocal} allRows={allRows} clientNames={clientNames} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Muted inherit section — active sites covered by the client-level default (no site-specific override needed).
          Only shown on the client_email_recipients by-field tab; no checkboxes (nothing to bulk-set). */}
      {viewMode === 'field' && activeTab === 'client_email_recipients' && inheritingRows.length > 0 && (
        <div className="border border-zinc-200 bg-zinc-50 rounded p-3 mb-4">
          <p className="text-sm font-medium text-zinc-500 mb-2">
            {inheritingRows.length} active site{inheritingRows.length > 1 ? 's' : ''} inherit{inheritingRows.length === 1 ? 's' : ''} client-level recipients — no site-specific address needed.
          </p>
          <table className="w-full text-sm border border-zinc-200 rounded bg-white">
            <thead className="bg-zinc-100">
              <tr>
                <th className="text-left px-3 py-2 text-zinc-600">Detachment</th>
                <th className="text-left px-3 py-2 text-zinc-600">Company</th>
                <th className="text-left px-3 py-2 text-zinc-600">Coverage</th>
              </tr>
            </thead>
            <tbody>
              {inheritingRows.map((r) => {
                const clientDef = r.client_default_recipients ?? []
                const clientName = r.client_id ? (clientNames[r.client_id] ?? '—') : '—'
                return (
                  <tr key={r.id} className="border-t border-zinc-200 align-top">
                    <td className="px-3 py-2">
                      <Link href={DETACH_FORM(r.id)} className={cn(TAP_MD, 'inline-flex items-center md:inline text-blue-700 underline')}>{r.name}</Link>
                    </td>
                    <td className="px-3 py-2 text-zinc-600">{clientName}</td>
                    <td className="px-3 py-2">
                      <span className="text-xs rounded-full bg-zinc-100 text-zinc-500 border border-zinc-200 px-2 py-0.5">
                        Inherits {clientDef.length} from {clientName}
                      </span>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* By-field table */}
      {viewMode === 'field' && (
        total === 0 ? (
          <p className="text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-4 py-3">
            ✓ No active sites missing "{field.label}".
          </p>
        ) : (
          <>
            <table className="w-full text-sm border border-zinc-200 rounded">
              <thead className="bg-zinc-50">
                <tr>
                  {bulkEligible && (
                    <th className="px-3 py-2 w-8">
                      <label className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center')}>
                        {/* tap-ok: native checkbox — the wrapping <label> is a real 44x44 box and forwards the tap */}
                        <input
                          type="checkbox"
                          ref={headerCheckboxRef}
                          checked={sel.allOnPageSelected}
                          onChange={(e) => sel.togglePage(matchingIds, e.target.checked)}
                          aria-label={`Select all ${total} sites missing ${field.label}`}
                          title={`Select all ${total} sites missing ${field.label}`}
                          className="cursor-pointer"
                        />
                      </label>
                    </th>
                  )}
                  <th className="text-left px-3 py-2">Detachment</th>
                  <th className="text-left px-3 py-2">Company</th>
                  <th className="text-left px-3 py-2 w-1/2">{field.label}</th>
                </tr>
              </thead>
              <tbody>
                {pageRows.map((r) => (
                  <tr key={r.id} className="border-t align-top">
                    {bulkEligible && (
                      <td className="px-3 py-2">
                        {/* shift-click ranges over the full `matching` set (all pages) — intentional,
                            consistent with the cross-page select-all in the header */}
                        <label className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center')}>
                          {/* tap-ok: native checkbox — the wrapping <label> is a real 44x44 box and forwards the tap */}
                          <input
                            type="checkbox"
                            checked={sel.isSelected(r.id)}
                            onClick={(e) => sel.toggle(r.id, { shift: (e as React.MouseEvent).shiftKey })}
                            onChange={() => {/* handled by onClick */}}
                            aria-label={`Select ${r.name}`}
                            className="cursor-pointer"
                          />
                        </label>
                      </td>
                    )}
                    <td className="px-3 py-2">
                      <Link href={DETACH_FORM(r.id)} className={cn(TAP_MD, 'inline-flex items-center md:inline text-blue-700 underline')}>{r.name}</Link>
                      {field.key === 'client_email_recipients' && r.incidentCount > 0 && (
                        <div className="mt-0.5 text-xs text-rose-700 font-medium">
                          ⚠ {r.incidentCount} incident{r.incidentCount > 1 ? 's' : ''} — clients not notified
                        </div>
                      )}
                      {field.key === 'client_email_recipients' && r.lastIncidentDate && (
                        <div className="mt-0.5 text-xs text-zinc-500">Last incident: <PhtDate instant={r.lastIncidentDate} /></div>
                      )}
                      {field.key === 'client_email_recipients' && r.lastEmailError && (
                        <div className="mt-0.5 text-xs text-rose-700 font-medium" title={r.lastEmailError}>
                          ✉ Last CI email failed{r.lastEmailedAt ? ` (${formatTimestampDatePHT(r.lastEmailedAt)})` : ''}
                        </div>
                      )}
                      {field.key === 'client_email_recipients' && !r.lastEmailError && r.lastEmailedAt && (
                        <div className="mt-0.5 text-xs text-zinc-400">Last emailed: <PhtDate instant={r.lastEmailedAt} /></div>
                      )}
                    </td>
                    <td className="px-3 py-2 text-zinc-600">
                      {r.client_id ? (clientNames[r.client_id] ?? '—') : '—'}
                    </td>
                    <td className="px-3 py-2">
                      <FieldEditor field={field} row={r} onSaved={applyLocal} allRows={allRows} clientNames={clientNames} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="flex items-center gap-3 mt-3 text-xs text-zinc-600">
              <button type="button" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}
                className={cn(TAP_MD, 'px-2 py-1 border rounded disabled:opacity-40')}>Prev</button>
              <span>{(page - 1) * perPage + 1}–{Math.min(page * perPage, total)} of {total}</span>
              <button type="button" disabled={page * perPage >= total} onClick={() => setPage((p) => p + 1)}
                className={cn(TAP_MD, 'px-2 py-1 border rounded disabled:opacity-40')}>Next</button>
              <select value={perPage} onChange={(e) => { setPerPage(Number(e.target.value)); setPage(1) }}
                className={cn(TAP_SELECT_MD, 'ml-auto border rounded px-1')}>
                {[25, 50, 100].map((n) => <option key={n} value={n}>{n}/page</option>)}
              </select>
            </div>
          </>
        )
      )}

      {/* By-site collapsible list */}
      {viewMode === 'site' && (
        siteRows.length === 0 ? (
          <p className="text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-4 py-3">
            ✓ No sites with data gaps.
          </p>
        ) : (
          <div className="space-y-2">
            {siteRows.slice((page - 1) * perPage, page * perPage).map(({ row: r, missing }) => (
              <details key={r.id} className="border border-zinc-200 rounded">
                <summary className="px-3 py-2 cursor-pointer flex flex-wrap items-center gap-2">
                  <Link href={DETACH_FORM(r.id)} className={cn(TAP_MD, 'inline-flex items-center text-blue-700 underline')}>{r.name}</Link>
                  <span className="text-zinc-500 text-xs">
                    {r.client_id ? (clientNames[r.client_id] ?? '') : ''}
                  </span>
                  {missing.map((f) => (
                    <span key={f.key} className="text-xs rounded-full bg-amber-100 text-amber-800 px-2 py-0.5">
                      {f.label}
                    </span>
                  ))}
                  {(r.client_email_recipients ?? []).length === 0 && (r.client_default_recipients ?? []).length > 0 && (
                    <span className="text-xs rounded-full bg-zinc-100 text-zinc-500 px-2 py-0.5">
                      Inherits {(r.client_default_recipients ?? []).length} from {r.client_id ? (clientNames[r.client_id] ?? 'client') : 'client'}
                    </span>
                  )}
                </summary>
                <div className="px-3 py-2 border-t space-y-3">
                  {missing.map((f) => (
                    <div key={f.key}>
                      <div className="text-xs font-medium text-zinc-600 mb-1">{f.label}</div>
                      <FieldEditor field={f} row={r} onSaved={applyLocal} allRows={allRows} clientNames={clientNames} />
                    </div>
                  ))}
                </div>
              </details>
            ))}
            <div className="flex gap-2 mt-2">
              <button type="button" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}
                className={cn(TAP_MD, 'text-xs px-2 py-1 border rounded disabled:opacity-40')}>Prev</button>
              <button type="button" disabled={page * perPage >= siteRows.length} onClick={() => setPage((p) => p + 1)}
                className={cn(TAP_MD, 'text-xs px-2 py-1 border rounded disabled:opacity-40')}>Next</button>
              <span className="text-xs text-zinc-500 self-center">{siteRows.length} sites with gaps</span>
            </div>
          </div>
        )
      )}

      {/* Bulk-confirm bar — the filing-start tab's answer to bulk-fill. Each
          site keeps its own auto-proposed date; this only records that a human
          agreed with it. */}
      {viewMode === 'field' && confirmEligible && confirmMsg && (
        <p role="status" aria-live="polite" className="text-sm text-zinc-700 mb-2">{confirmMsg}</p>
      )}
      {viewMode === 'field' && confirmEligible && sel.count > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-30 flex justify-center p-3 pointer-events-none">
          <div className="pointer-events-auto bg-white shadow-lg border border-zinc-200 rounded-full px-4 py-2 flex items-center gap-3 text-sm">
            <span role="status" aria-live="polite" aria-atomic="true" className="text-zinc-700">
              {sel.count} selected
            </span>
            <button
              type="button"
              disabled={confirming}
              onClick={async () => {
                setConfirming(true)
                setConfirmMsg(null)
                const ids = [...sel.ids]
                const res = await confirmDtrFilingStart(ids)
                setConfirming(false)
                if ('error' in res) { setConfirmMsg(res.error); return }
                // Optimistic merge: rows whose source flips to 'confirmed' stop
                // matching this tab's isMissing and drop out of the list.
                for (const id of ids) {
                  if (rows[id]?.dtr_filing_start_date) {
                    applyLocal(id, { dtr_filing_start_source: 'confirmed' })
                  }
                }
                setConfirmMsg(
                  res.skipped > 0
                    ? `Confirmed ${res.count}. ${res.skipped} skipped — no proposed date to confirm.`
                    : `Confirmed ${res.count}.`,
                )
                sel.clear()
              }}
              className={cn(TAP_MD, 'text-xs px-3 py-1 rounded-full bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50')}
            >
              {confirming ? 'Confirming…' : `Confirm ${sel.count} proposed date${sel.count === 1 ? '' : 's'}`}
            </button>
            <button
              type="button"
              onClick={() => sel.clear()}
              className={cn(TAP_MD, 'text-xs text-zinc-500 hover:text-zinc-800')}
            >
              Clear
            </button>
          </div>
        </div>
      )}

      {/* Bulk-fill bar — visible when selections exist in field mode on eligible tabs */}
      {viewMode === 'field' && bulkEligible && sel.count > 0 && (
        <div className="fixed inset-x-0 bottom-0 z-30 flex justify-center p-3 pointer-events-none">
          <div className="pointer-events-auto bg-white shadow-lg border border-zinc-200 rounded-full px-4 py-2 flex items-center gap-3 text-sm">
            <span role="status" aria-live="polite" aria-atomic="true" className="text-zinc-700">
              {sel.count} selected
            </span>
            <button
              type="button"
              onClick={() => setBulkDialogOpen(true)}
              className={cn(TAP_MD, 'text-xs px-3 py-1 rounded-full bg-blue-600 text-white hover:bg-blue-700')}
            >
              Set {field.label} for {sel.count} selected…
            </button>
            <button
              type="button"
              onClick={() => sel.clear()}
              className={cn(TAP_MD, 'text-xs text-zinc-500 hover:text-zinc-800')}
            >
              Clear
            </button>
          </div>
        </div>
      )}

      {/* Bulk-fill dialog */}
      {bulkDialogOpen && (
        <BulkFillDialog
          field={field}
          count={sel.count}
          selectedIds={sel.ids}
          allRows={allRows}
          clientNames={clientNames}
          onApplied={(patch, ids) => {
            for (const id of ids) applyLocal(id, patch)
            sel.clear()
            setBulkDialogOpen(false)
          }}
          onClose={() => setBulkDialogOpen(false)}
        />
      )}

      {/* Import-from-spreadsheet dialog */}
      {importDialogOpen && (
        <ImportDialog
          onClose={() => setImportDialogOpen(false)}
          onApplied={(patches) => {
            for (const { id, patch } of patches) applyLocal(id, patch)
          }}
        />
      )}

      </>}
    </div>
  )
}

// ---- Bulk-fill dialog -------------------------------------------------------

function BulkFillDialog({
  field, count, selectedIds, allRows, clientNames, onApplied, onClose,
}: {
  field: RemediationField
  count: number
  selectedIds: string[]
  allRows: RemediationRow[]
  clientNames: Record<string, string>
  onApplied: (patch: RemediationPatch, ids: string[]) => void
  onClose: () => void
}) {
  const today = useToday()
  const [pending, startTransition] = useTransition()
  const [value, setValue] = useState('')
  const [touched, setTouched] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null)
  const dialogTitleId = useId()

  useFocusTrap(true, dialogRef)

  // Focus the input on open + body scroll lock + Escape to close.
  useEffect(() => {
    const t = setTimeout(() => inputRef.current?.focus(), 0)
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape') onClose() }
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', onKey)
    return () => {
      clearTimeout(t)
      document.body.style.overflow = prevOverflow
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  const isEmpty = value.trim() === ''

  // Bulk "Copy from {client}" prefill — only when all selected rows share one client.
  const bulkCopy = useMemo(() => {
    if (field.key !== 'client_email_recipients') return null
    const selectedSet = new Set(selectedIds)
    const selectedRows = allRows.filter((r) => selectedSet.has(r.id))
    const clientIds = [...new Set(selectedRows.map((r) => r.client_id).filter((id): id is string => id !== null))]
    if (clientIds.length !== 1) return null
    const clientId = clientIds[0]
    // excludeId '' = exclude no row: union across ALL active siblings of this client
    // (the selected rows are empty by definition so they contribute nothing).
    const siblings = siblingRecipientUnion(allRows, clientId, '')
    return siblings.length > 0 ? { siblings, clientId } : null
  }, [field.key, selectedIds, allRows])

  function handleApply() {
    if (isEmpty || pending) return
    setError(null)
    const patch: RemediationPatch =
      field.key === 'client_email_recipients'
        ? { client_email_recipients: parseEmailList(value) }
        : ({ [field.key]: value } as RemediationPatch)
    startTransition(async () => {
      const res = await bulkPatchDetachmentFields(selectedIds, patch)
      if ('error' in res) { setError(res.error); return }
      onApplied(patch, selectedIds)
    })
  }

  return (
    <div
      // tap-ok: full-screen backdrop — click-anywhere-to-close, not a discrete tap target
      className="fixed inset-0 z-40 bg-black/40 flex items-center justify-center p-4"
      onClick={() => { if (!pending) onClose() }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={dialogTitleId}
        className="bg-white rounded-lg shadow-xl max-w-md w-full p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id={dialogTitleId} className="text-base font-semibold mb-3">
          Set {field.label} for {count} site{count !== 1 ? 's' : ''}
        </h3>

        {field.editor === 'email-list' ? (
          <>
            {bulkCopy && (
              <button
                type="button"
                onClick={() => { setValue(bulkCopy.siblings.join(', ')); setTouched(true) }}
                title={`Copy the ${bulkCopy.siblings.length} recipient${bulkCopy.siblings.length !== 1 ? 's' : ''} used by other ${clientNames[bulkCopy.clientId] ?? 'client'} sites`}
                className={cn(TAP_MD, 'mb-2 text-xs rounded-full border border-blue-200 bg-blue-50 text-blue-700 px-2 py-0.5 hover:bg-blue-100')}
              >
                Copy from {clientNames[bulkCopy.clientId] ?? 'client'} ({bulkCopy.siblings.length})
              </button>
            )}
            <textarea
              ref={(el) => { inputRef.current = el }}
              value={value}
              onChange={(e) => { setValue(e.target.value); setTouched(true) }}
              placeholder="email1@x.com, email2@x.com"
              rows={3}
              className={cn(TAP_MD, 'block w-full border border-zinc-300 rounded px-2 py-1.5 text-base md:text-sm')}
            />
          </>
        ) : (
          <input
            ref={(el) => { inputRef.current = el }}
            type={field.editor === 'date' ? 'date' : 'text'}
            max={field.key === 'end_date' ? today : undefined}
            value={value}
            onChange={(e) => { setValue(e.target.value); setTouched(true) }}
            className={cn(TAP_MD, 'block w-full border border-zinc-300 rounded px-2 py-1.5 text-base md:text-sm')}
          />
        )}

        {isEmpty && touched && (
          <p className="mt-1 text-xs text-zinc-500">
            {field.editor === 'email-list'
              ? 'Enter at least one email address to apply.'
              : 'Enter a value to apply.'}
          </p>
        )}

        {error && (
          <p className="mt-2 text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded px-2 py-1">
            {error}
          </p>
        )}

        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={pending}
            className={cn(TAP_MD, 'px-3 py-1.5 rounded border border-zinc-300 text-sm hover:bg-zinc-50 disabled:opacity-50')}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleApply}
            disabled={isEmpty || pending}
            className={cn(TAP_MD, 'px-3 py-1.5 rounded text-sm text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed')}
          >
            {pending ? 'Applying…' : `Apply to ${count} site${count !== 1 ? 's' : ''}`}
          </button>
        </div>
      </div>
    </div>
  )
}

// ---- Per-field inline editor -------------------------------------------------

function FieldEditor({
  field, row, onSaved, allRows, clientNames,
}: {
  field: RemediationField
  row: RemediationRow
  onSaved: (id: string, patch: RemediationPatch) => void
  allRows: RemediationRow[]
  clientNames: Record<string, string>
}) {
  const today = useToday()
  const [pending, startTransition] = useTransition()
  const [testPending, startTestTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [testMsg, setTestMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [value, setValue] = useState<string>(() => {
    if (field.key === 'client_email_recipients') return (row.client_email_recipients ?? []).join(', ')
    if (field.key === 'start_date') return row.start_date ?? ''
    if (field.key === 'end_date') return row.end_date ?? ''
    const raw = (row as Record<string, unknown>)[field.key]
    return typeof raw === 'string' ? raw : ''
  })

  const siblings = field.key === 'client_email_recipients'
    ? siblingRecipientUnion(allRows, row.client_id, row.id)
    : []

  // For the "Send test" button: parse + validate current input value.
  const testEmails = field.key === 'client_email_recipients' ? parseEmailList(value) : []
  const testReady = testEmails.length > 0 && invalidEmails(testEmails).length === 0

  if (field.editor === 'link-out' && field.key !== 'coordinates') {
    return (
      <Link href={field.hrefFor!(row)} className={cn(TAP_MD, 'inline-flex items-center md:inline text-blue-700 underline text-sm')}>
        Add Authorized Manhour →
      </Link>
    )
  }

  if (field.key === 'coordinates') {
    return <CoordinatePickerField row={row} onSaved={onSaved} />
  }

  function save() {
    setError(null)
    const patch: RemediationPatch =
      field.key === 'client_email_recipients'
        ? { client_email_recipients: parseEmailList(value) }
        : ({ [field.key]: value } as RemediationPatch)
    startTransition(async () => {
      const res = await patchDetachmentFields(row.id, patch)
      if ('error' in res) { setError(res.error); return }
      onSaved(row.id, patch) // row no longer matches isMissing → drops out
    })
  }

  return (
    <div className="flex flex-col gap-1">
      {siblings.length > 0 && (
        <button
          type="button"
          onClick={() => setValue(siblings.join(', '))}
          title={`Copy the ${siblings.length} recipient${siblings.length !== 1 ? 's' : ''} used by other ${clientNames[row.client_id ?? ''] ?? 'client'} sites`}
          className={cn(TAP_MD, 'self-start text-xs rounded-full border border-blue-200 bg-blue-50 text-blue-700 px-2 py-0.5 hover:bg-blue-100')}
        >
          Copy from {clientNames[row.client_id ?? ''] ?? 'client'} ({siblings.length})
        </button>
      )}
      <div className="flex items-center gap-2">
        <input
          type={field.editor === 'date' ? 'date' : 'text'}
          max={field.key === 'end_date' ? today : undefined}
          value={value}
          onChange={(e) => { setValue(e.target.value); setTestMsg(null) }}
          placeholder={field.key === 'client_email_recipients' ? 'email1@x.com, email2@x.com' : ''}
          className={cn(TAP_MD, 'flex-1 border border-zinc-300 rounded px-2 py-1 text-base md:text-sm')}
        />
        <button type="button" onClick={save} disabled={pending || testPending}
          className={cn(TAP_MD, 'text-xs px-3 py-1 rounded bg-blue-600 text-white disabled:opacity-50')}>
          {pending ? 'Saving…' : 'Save'}
        </button>
        {field.key === 'client_email_recipients' && (
          <button
            type="button"
            disabled={!testReady || testPending || pending}
            onClick={() => {
              setTestMsg(null)
              startTestTransition(async () => {
                const res = await sendTestIncidentEmail(row.id, testEmails)
                if ('error' in res) {
                  setTestMsg({ kind: 'error', text: res.error })
                } else {
                  setTestMsg({ kind: 'ok', text: 'Test sent ✓' })
                }
              })
            }}
            className={cn(TAP_MD, 'text-xs px-3 py-1 rounded border border-zinc-300 text-zinc-700 hover:bg-zinc-50 disabled:opacity-40 disabled:cursor-not-allowed')}
          >
            {testPending ? 'Sending…' : 'Send test'}
          </button>
        )}
        <FieldHistoryPopover
          detachmentId={row.id}
          field={field.key}
          fieldLabel={field.label}
        />
      </div>
      {error && <span className="text-xs text-rose-700">{error}</span>}
      {testMsg && (
        <span className={`text-xs ${testMsg.kind === 'ok' ? 'text-emerald-700' : 'text-rose-700'}`}>
          {testMsg.text}
        </span>
      )}
    </div>
  )
}

// ---- Inline coordinate picker for the "coordinates" field -------------------

function CoordinatePickerField({
  row,
  onSaved,
}: {
  row: RemediationRow
  onSaved: (id: string, patch: RemediationPatch) => void
}) {
  const [open, setOpen] = useState(false)
  const [pending, startTransition] = useTransition()
  const [pickedLat, setPickedLat] = useState<number | null>(null)
  const [pickedLng, setPickedLng] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [savedMsg, setSavedMsg] = useState<string | null>(null)
  // Stable id for aria-controls / id linkage on the disclosure toggle.
  const mapRegionId = useId()

  // Seed the picker position from whatever the row already has (may be null).
  const seedLat = pickedLat ?? row.latitude ?? null
  const seedLng = pickedLng ?? row.longitude ?? null

  function handlePick(lat: number, lng: number) {
    setPickedLat(lat)
    setPickedLng(lng)
    setError(null)
    setSavedMsg(null)
  }

  function handleSave() {
    if (pickedLat == null || pickedLng == null) return
    setError(null)
    setSavedMsg(null)
    startTransition(async () => {
      const res = await setDetachmentCoordinates(row.id, pickedLat, pickedLng)
      if ('error' in res) { setError(res.error); return }
      setSavedMsg(`Saved: ${pickedLat.toFixed(5)}, ${pickedLng.toFixed(5)}`)
      // Drop the row optimistically — coordinates are no longer missing.
      onSaved(row.id, { latitude: pickedLat, longitude: pickedLng })
    })
  }

  return (
    <div className="flex flex-col gap-1">
      {/* Primary action: inline map picker (collapsed by default) */}
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-controls={mapRegionId}
          className={cn(TAP_MD, 'text-xs px-2 py-1 rounded border border-zinc-300 text-zinc-700 hover:bg-zinc-50')}
        >
          {open ? 'Hide map' : 'Pick on map'}
        </button>
        {/* Secondary action: existing geocoder tool link — always visible */}
        <Link
          href="/dashboard/admin/clients/detachments/geocoding"
          className={cn(TAP_MD, 'inline-flex items-center text-xs text-blue-700 underline')}
        >
          Open geocoding tool →
        </Link>
      </div>

      {open && (
        <div id={mapRegionId} className="mt-1 border border-zinc-200 rounded overflow-hidden">
          <div className="px-2 pt-2 pb-1 bg-zinc-50 border-b border-zinc-200 text-xs text-zinc-500">
            Click the map or drag the marker to set coordinates.
            {seedLat != null && seedLng != null && (
              <span className="ml-1 font-mono text-zinc-700">
                {seedLat.toFixed(5)}, {seedLng.toFixed(5)}
              </span>
            )}
          </div>
          <CoordinatePickerMiniDynamic
            initialLat={seedLat}
            initialLng={seedLng}
            onPick={handlePick}
          />
          {pickedLat != null && pickedLng != null && (
            <div className="px-2 py-1.5 bg-zinc-50 border-t border-zinc-200 flex items-center gap-2">
              <span className="text-xs text-zinc-600 font-mono">
                {pickedLat.toFixed(5)}, {pickedLng.toFixed(5)}
              </span>
              <button
                type="button"
                onClick={handleSave}
                disabled={pending}
                className={cn(TAP_MD, 'text-xs px-3 py-1 rounded bg-blue-600 text-white disabled:opacity-50')}
              >
                {pending ? 'Saving…' : 'Save pin'}
              </button>
            </div>
          )}
        </div>
      )}

      {error && (
        <span role="status" aria-live="polite" aria-atomic="true" className="text-xs text-rose-700">
          {error}
        </span>
      )}
      {savedMsg && <span className="text-xs text-emerald-700">{savedMsg}</span>}
    </div>
  )
}
