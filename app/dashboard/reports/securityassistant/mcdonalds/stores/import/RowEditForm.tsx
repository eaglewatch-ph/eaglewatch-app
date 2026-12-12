'use client'
import { useState } from 'react'
import { IMPORT_FIELDS, IMPORT_FIELD_LABELS, type NormalizedStoreRow } from '@/lib/mcdo-stores/import/types'

// store_code (identity, not in IMPORT_FIELDS) + the 12 IMPORT_FIELDS.
const FIELDS: { key: keyof NormalizedStoreRow; label: string }[] = [
  { key: 'store_code', label: 'Store code' },
  ...IMPORT_FIELDS.map((f) => ({ key: f as keyof NormalizedStoreRow, label: IMPORT_FIELD_LABELS[f] })),
]

function emptyRow(initial: Partial<NormalizedStoreRow>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const { key } of FIELDS) out[key] = (initial[key] ?? '') as string
  return out
}

export default function RowEditForm({
  initial, busy, onSubmit, onCancel, canEdit = false,
}: {
  initial: Partial<NormalizedStoreRow>
  busy: boolean
  onSubmit: (row: NormalizedStoreRow) => void
  onCancel: () => void
  /** Classification write axis for 'reports-sa', computed server-side and
   *  threaded down — never re-derived here. Defaults to false so an
   *  unthreaded caller fails closed. */
  canEdit?: boolean
}) {
  const [vals, setVals] = useState<Record<string, string>>(() => emptyRow(initial))
  const canSave = vals.store_code.trim().length > 0 && vals.store_name.trim().length > 0

  function submit() {
    if (!canSave) return
    const row = {} as NormalizedStoreRow
    for (const { key } of FIELDS) {
      const v = vals[key].trim()
      ;(row[key] as string | null) = key === 'store_code' || key === 'store_name' ? v : (v.length ? v : null)
    }
    onSubmit(row)
  }

  return (
    <div className="rounded-md border border-blue-200 bg-blue-50/40 p-3 space-y-3">
      <fieldset disabled={!canEdit} className="contents">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {FIELDS.map(({ key, label }) => (
            <label key={key} className="block text-xs font-medium text-gray-600">
              {label}
              {(key === 'store_code' || key === 'store_name') && <span className="text-red-500"> *</span>}
              <input
                value={vals[key]}
                onChange={(e) => setVals((v) => ({ ...v, [key]: e.target.value }))}
                disabled={busy}
                className="mt-0.5 block w-full rounded border border-gray-300 px-2 py-1 text-sm disabled:opacity-50"
              />
            </label>
          ))}
        </div>
      </fieldset>
      <div className="flex gap-2">
        {canEdit && (
          <button type="button" onClick={submit} disabled={busy || !canSave}
            className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50">
            {busy ? 'Saving…' : 'Save row'}
          </button>
        )}
        <button type="button" onClick={onCancel} disabled={busy}
          className="rounded-md border border-gray-300 px-3 py-1.5 text-sm disabled:opacity-50">
          Cancel
        </button>
      </div>
    </div>
  )
}
