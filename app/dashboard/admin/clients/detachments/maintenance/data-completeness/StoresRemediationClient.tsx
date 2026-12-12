'use client'

import { useEffect, useId, useMemo, useRef, useState, useTransition } from 'react'
import {
  STORE_REMEDIATION_FIELDS,
  isActiveStore,
  storeFieldByKey,
  storeHasInvalidClientEmails,
  storeMissingFieldsFor,
  storeSiblingRecipientUnion,
  invalidEmails,
  type StoreRemediationField,
  type StoreRemediationFieldKey,
  type StoreRemediationRow,
  type StoreRemediationPatch,
} from '@/lib/stores/remediation'
import { parseEmailList } from '@/lib/detachments/remediation'
import { patchStoreFields, bulkPatchStoreFields } from './store-actions'
import { useRowSelection } from '@/components/admin/bulk/useRowSelection'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

const PER_PAGE_DEFAULT = 25

export default function StoresRemediationClient({
  storeRows,
  clientNames,
}: {
  storeRows: StoreRemediationRow[]
  clientNames: Record<string, string>
}) {
  // Local mutable copy — optimistic row dropout on save.
  const [rows, setRows] = useState<Record<string, StoreRemediationRow>>(() => {
    const m: Record<string, StoreRemediationRow> = {}
    for (const r of storeRows) m[r.id] = r
    return m
  })
  const allRows = useMemo(() => Object.values(rows), [rows])

  const [activeTab, setActiveTab] = useState<StoreRemediationFieldKey>('client_email_recipients')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [perPage, setPerPage] = useState(PER_PAGE_DEFAULT)
  const [bulkDialogOpen, setBulkDialogOpen] = useState(false)

  const field = storeFieldByKey(activeTab)!

  // Per-field counts for KPI chips (active stores only).
  const counts = useMemo(() => {
    const c: Record<string, number> = {}
    for (const f of STORE_REMEDIATION_FIELDS) {
      c[f.key] = allRows.filter((r) => isActiveStore(r.status) && f.isMissing(r)).length
    }
    return c
  }, [allRows])

  // Count of active stores with invalid email addresses.
  const invalidCount = useMemo(
    () => allRows.filter((r) => isActiveStore(r.status) && storeHasInvalidClientEmails(r)).length,
    [allRows],
  )

  // Rows missing the active field (active stores only), searched.
  const matching = useMemo(() => {
    const scoped = allRows.filter((r) => isActiveStore(r.status) && field.isMissing(r))
    const q = search.trim().toLowerCase()
    const searched = q
      ? scoped.filter(
          (r) =>
            r.name.toLowerCase().includes(q) ||
            (r.client_id ? (clientNames[r.client_id] ?? '').toLowerCase().includes(q) : false),
        )
      : scoped
    return [...searched].sort((a, b) => a.name.localeCompare(b.name))
  }, [allRows, field, search, clientNames])

  const total = matching.length
  const pageRows = matching.slice((page - 1) * perPage, page * perPage)

  const matchingIds = useMemo(() => matching.map((r) => r.id), [matching])
  const sel = useRowSelection(matchingIds)

  // Invalid-email rows (active stores with invalid client_email_recipients).
  const invalidEmailRows = useMemo(() => {
    const active = allRows.filter((r) => isActiveStore(r.status) && storeHasInvalidClientEmails(r))
    const q = search.trim().toLowerCase()
    const searched = q
      ? active.filter(
          (r) =>
            r.name.toLowerCase().includes(q) ||
            (r.client_id ? (clientNames[r.client_id] ?? '').toLowerCase().includes(q) : false),
        )
      : active
    return [...searched].sort((a, b) => a.name.localeCompare(b.name))
  }, [allRows, search, clientNames])

  // Snap page back if it goes out of range after row dropout or filter change.
  const pageCount = Math.max(1, Math.ceil(total / perPage))
  useEffect(() => {
    if (page > pageCount) setPage(pageCount)
  }, [page, pageCount])

  function applyLocal(id: string, patch: StoreRemediationPatch) {
    setRows((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } as StoreRemediationRow }))
  }

  const headerCheckboxRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const el = headerCheckboxRef.current
    if (el) el.indeterminate = sel.someOnPageSelected && !sel.allOnPageSelected
  }, [sel.someOnPageSelected, sel.allOnPageSelected])

  // Total active stores with any gap (for the all-complete empty state).
  const totalGaps = useMemo(
    () => allRows.filter((r) => storeMissingFieldsFor(r).length > 0).length,
    [allRows],
  )

  if (totalGaps === 0) {
    return (
      <p className="text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-4 py-3">
        ✓ All active stores have complete data.
      </p>
    )
  }

  return (
    <div>
      {/* KPI chips — hide fields whose count has hit zero */}
      <div className="flex flex-wrap gap-2 mb-4">
        {STORE_REMEDIATION_FIELDS.filter((f) => counts[f.key] > 0).map((f) => (
          <button
            key={f.key}
            type="button"
            onClick={() => { setActiveTab(f.key); setPage(1) }}
            aria-pressed={activeTab === f.key}
            className={cn(TAP_MD, `rounded-lg border px-3 py-1.5 text-xs font-medium ${activeTab === f.key ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-zinc-700 border-zinc-300'}`)}
          >
            {f.label}: {counts[f.key] ?? 0}
            {f.key === 'client_email_recipients' && invalidCount > 0 && (
              <span className={`ml-1 ${activeTab === f.key ? 'text-rose-200' : 'text-rose-600'}`}>
                ({invalidCount} invalid)
              </span>
            )}
          </button>
        ))}
      </div>

      {/* Export + search */}
      <div className="flex items-center gap-2 mb-3">
        <a
          href="/api/export/stores-remediation"
          className={cn(TAP_MD, 'inline-flex items-center text-xs px-3 py-1.5 border border-zinc-300 rounded-lg text-zinc-700 hover:bg-zinc-50')}
        >
          Export CSV
        </a>
      </div>

      <input
        type="search"
        value={search}
        onChange={(e) => { setSearch(e.target.value); setPage(1) }}
        placeholder="Search by store or company…"
        className={cn(TAP_MD, 'w-full sm:w-80 mb-3 border border-zinc-300 rounded-lg px-3 py-2 text-base md:text-sm')}
      />

      {/* Invalid-email red section — only on client_email_recipients tab */}
      {activeTab === 'client_email_recipients' && invalidEmailRows.length > 0 && (
        <div className="border border-rose-300 bg-rose-50 rounded p-3 mb-4">
          <p className="text-sm font-medium text-rose-700 mb-2">
            ⚠ {invalidEmailRows.length} active store{invalidEmailRows.length > 1 ? 's' : ''} have an invalid email address (missing &ldquo;@&rdquo;) — fix the format below.
          </p>
          <table className="w-full text-sm border border-rose-200 rounded bg-white">
            <thead className="bg-rose-100">
              <tr>
                <th className="text-left px-3 py-2 text-rose-800">Store</th>
                <th className="text-left px-3 py-2 text-rose-800">Company</th>
                <th className="text-left px-3 py-2 w-1/2 text-rose-800">Client email recipients</th>
              </tr>
            </thead>
            <tbody>
              {invalidEmailRows.map((r) => (
                <tr key={r.id} className="border-t border-rose-200 align-top">
                  <td className="px-3 py-2 font-medium text-sm">{r.name}</td>
                  <td className="px-3 py-2 text-zinc-600">
                    {r.client_id ? (clientNames[r.client_id] ?? '—') : '—'}
                  </td>
                  <td className="px-3 py-2">
                    <StoreFieldEditor
                      field={storeFieldByKey('client_email_recipients')!}
                      row={r}
                      onSaved={applyLocal}
                      allRows={allRows}
                      clientNames={clientNames}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Main table */}
      {total === 0 ? (
        <p className="text-emerald-700 bg-emerald-50 border border-emerald-200 rounded px-4 py-3">
          ✓ No active stores missing &ldquo;{field.label}&rdquo;.
        </p>
      ) : (
        <>
          <table className="w-full text-sm border border-zinc-200 rounded">
            <thead className="bg-zinc-50">
              <tr>
                <th className="px-3 py-2 w-8">
                  <label className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center')}>
                    {/* tap-ok: native checkbox — the wrapping <label> is a real 44x44 box and forwards the tap */}
                    <input
                      type="checkbox"
                      ref={headerCheckboxRef}
                      checked={sel.allOnPageSelected}
                      onChange={(e) => sel.togglePage(matchingIds, e.target.checked)}
                      aria-label={`Select all ${total} stores missing ${field.label}`}
                      title={`Select all ${total} stores missing ${field.label}`}
                      className="cursor-pointer"
                    />
                  </label>
                </th>
                <th className="text-left px-3 py-2">Store</th>
                <th className="text-left px-3 py-2">Company</th>
                <th className="text-left px-3 py-2 w-1/2">{field.label}</th>
              </tr>
            </thead>
            <tbody>
              {pageRows.map((r) => (
                <tr key={r.id} className="border-t align-top">
                  <td className="px-3 py-2">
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
                  <td className="px-3 py-2 font-medium">{r.name}</td>
                  <td className="px-3 py-2 text-zinc-600">
                    {r.client_id ? (clientNames[r.client_id] ?? '—') : '—'}
                  </td>
                  <td className="px-3 py-2">
                    <StoreFieldEditor
                      field={field}
                      row={r}
                      onSaved={applyLocal}
                      allRows={allRows}
                      clientNames={clientNames}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex items-center gap-3 mt-3 text-xs text-zinc-600">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => setPage((p) => p - 1)}
              className={cn(TAP_MD, 'px-2 py-1 border rounded disabled:opacity-40')}
            >
              Prev
            </button>
            <span>
              {(page - 1) * perPage + 1}–{Math.min(page * perPage, total)} of {total}
            </span>
            <button
              type="button"
              disabled={page * perPage >= total}
              onClick={() => setPage((p) => p + 1)}
              className={cn(TAP_MD, 'px-2 py-1 border rounded disabled:opacity-40')}
            >
              Next
            </button>
            <select
              value={perPage}
              onChange={(e) => { setPerPage(Number(e.target.value)); setPage(1) }}
              className={cn(TAP_SELECT_MD, 'ml-auto border rounded px-1')}
            >
              {[25, 50, 100].map((n) => (
                <option key={n} value={n}>
                  {n}/page
                </option>
              ))}
            </select>
          </div>
        </>
      )}

      {/* Bulk-fill bar */}
      {sel.count > 0 && (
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
        <StoreBulkFillDialog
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
    </div>
  )
}

// ---- Store bulk-fill dialog -------------------------------------------------

function StoreBulkFillDialog({
  field,
  count,
  selectedIds,
  allRows,
  clientNames,
  onApplied,
  onClose,
}: {
  field: StoreRemediationField
  count: number
  selectedIds: string[]
  allRows: StoreRemediationRow[]
  clientNames: Record<string, string>
  onApplied: (patch: StoreRemediationPatch, ids: string[]) => void
  onClose: () => void
}) {
  const [pending, startTransition] = useTransition()
  const [value, setValue] = useState('')
  const [touched, setTouched] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null)
  const dialogTitleId = useId()

  useFocusTrap(true, dialogRef)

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
    const clientIds = [
      ...new Set(
        selectedRows.map((r) => r.client_id).filter((id): id is string => id !== null),
      ),
    ]
    if (clientIds.length !== 1) return null
    const clientId = clientIds[0]
    // excludeId '' = exclude no row: union across ALL active siblings of this client
    // (the selected rows are empty by definition so they contribute nothing).
    const siblings = storeSiblingRecipientUnion(allRows, clientId, '')
    return siblings.length > 0 ? { siblings, clientId } : null
  }, [field.key, selectedIds, allRows])

  function handleApply() {
    if (isEmpty || pending) return
    setError(null)
    const patch: StoreRemediationPatch =
      field.key === 'client_email_recipients'
        ? { client_email_recipients: parseEmailList(value) }
        : { remarks: value }
    startTransition(async () => {
      const res = await bulkPatchStoreFields(selectedIds, patch)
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
          Set {field.label} for {count} store{count !== 1 ? 's' : ''}
        </h3>

        {field.editor === 'email-list' ? (
          <>
            {bulkCopy && (
              <button
                type="button"
                onClick={() => { setValue(bulkCopy.siblings.join(', ')); setTouched(true) }}
                title={`Copy the ${bulkCopy.siblings.length} recipient${bulkCopy.siblings.length !== 1 ? 's' : ''} used by other ${clientNames[bulkCopy.clientId] ?? 'client'} stores`}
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
            type="text"
            value={value}
            onChange={(e) => { setValue(e.target.value); setTouched(true) }}
            placeholder="Enter remarks…"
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
            {pending ? 'Applying…' : `Apply to ${count} store${count !== 1 ? 's' : ''}`}
          </button>
        </div>
      </div>
    </div>
  )
}

// ---- Per-field inline editor ------------------------------------------------

function StoreFieldEditor({
  field,
  row,
  onSaved,
  allRows,
  clientNames,
}: {
  field: StoreRemediationField
  row: StoreRemediationRow
  onSaved: (id: string, patch: StoreRemediationPatch) => void
  allRows: StoreRemediationRow[]
  clientNames: Record<string, string>
}) {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [value, setValue] = useState<string>(() => {
    if (field.key === 'client_email_recipients')
      return (row.client_email_recipients ?? []).join(', ')
    const raw = (row as Record<string, unknown>)[field.key]
    return typeof raw === 'string' ? raw : ''
  })

  const siblings =
    field.key === 'client_email_recipients'
      ? storeSiblingRecipientUnion(allRows, row.client_id, row.id)
      : []

  // Inline email validation (non-blocking display only).
  const parsed = field.key === 'client_email_recipients' ? parseEmailList(value) : []
  const badEmails = field.key === 'client_email_recipients' ? invalidEmails(parsed) : []

  function save() {
    setError(null)
    const patch: StoreRemediationPatch =
      field.key === 'client_email_recipients'
        ? { client_email_recipients: parseEmailList(value) }
        : { remarks: value }
    startTransition(async () => {
      const res = await patchStoreFields(row.id, patch)
      if ('error' in res) { setError(res.error); return }
      onSaved(row.id, patch)
    })
  }

  return (
    <div className="flex flex-col gap-1">
      {siblings.length > 0 && (
        <button
          type="button"
          onClick={() => setValue(siblings.join(', '))}
          title={`Copy the ${siblings.length} recipient${siblings.length !== 1 ? 's' : ''} used by other ${clientNames[row.client_id ?? ''] ?? 'client'} stores`}
          className={cn(TAP_MD, 'self-start text-xs rounded-full border border-blue-200 bg-blue-50 text-blue-700 px-2 py-0.5 hover:bg-blue-100')}
        >
          Copy from {clientNames[row.client_id ?? ''] ?? 'client'} ({siblings.length})
        </button>
      )}

      {field.editor === 'email-list' ? (
        <div className="flex flex-col gap-1">
          <div className="flex gap-2">
            <input
              type="text"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="email1@x.com, email2@x.com"
              className={cn(TAP_MD, 'flex-1 border border-zinc-300 rounded px-2 py-1 text-base md:text-sm')}
            />
            <button
              type="button"
              onClick={save}
              disabled={pending}
              className={cn(TAP_MD, 'text-xs px-3 py-1 rounded bg-blue-600 text-white disabled:opacity-50')}
            >
              {pending ? 'Saving…' : 'Save'}
            </button>
          </div>
          {badEmails.length > 0 && (
            <span className="text-xs text-rose-700">
              Invalid: {badEmails.join(', ')}
            </span>
          )}
        </div>
      ) : (
        <div className="flex gap-2">
          <input
            type="text"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="Enter remarks…"
            className={cn(TAP_MD, 'flex-1 border border-zinc-300 rounded px-2 py-1 text-base md:text-sm')}
          />
          <button
            type="button"
            onClick={save}
            disabled={pending}
            className={cn(TAP_MD, 'text-xs px-3 py-1 rounded bg-blue-600 text-white disabled:opacity-50')}
          >
            {pending ? 'Saving…' : 'Save'}
          </button>
        </div>
      )}

      {error && <span className="text-xs text-rose-700">{error}</span>}
    </div>
  )
}
