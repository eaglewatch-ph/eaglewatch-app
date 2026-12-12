'use client'
import { useState } from 'react'
import { PhtDate } from '@/components/datetime/PhtDate'
import { IMPORT_FIELD_LABELS, type ImportPlan, type FieldChange, type CodeChange, type ColumnBlanking, type ImportField, type LayoutSuspectSheet, type ReusedCode } from '@/lib/mcdo-stores/import/types'
import RowEditForm from './RowEditForm'
import type { RevisionOp } from '@/lib/mcdo-stores/import/revise'
import type { NormalizedStoreRow } from '@/lib/mcdo-stores/import/types'

// ---------------------------------------------------------------------------
// Small local helpers
// ---------------------------------------------------------------------------

const pillBase = 'inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium'

/** Dot + label used inside each <summary>. */
function BucketLabel({ color, label }: { color: string; label: string }) {
  return (
    <span className="flex items-center gap-2">
      <span className={`h-2 w-2 rounded-full ${color}`} aria-hidden />
      {label}
    </span>
  )
}

/** Count badge placed at the end of each <summary>. */
function CountBadge({ count, cls }: { count: number; cls: string }) {
  return (
    <span className={`rounded-full border px-2 py-0.5 text-xs font-medium ${cls}`}>{count}</span>
  )
}

/** Collapsible section wrapper. Hides itself when count === 0. */
function Section({
  label, count, dotColor, badgeCls, borderCls, bgCls, defaultOpen, children,
}: {
  label: string; count: number
  dotColor: string; badgeCls: string; borderCls: string; bgCls: string
  defaultOpen?: boolean; children: React.ReactNode
}) {
  if (count === 0) return null
  return (
    <details className={`rounded-lg border ${borderCls} ${bgCls}`} open={defaultOpen}>
      <summary className="flex cursor-pointer items-center justify-between px-3 py-2.5 text-sm font-medium text-gray-900 hover:brightness-[0.97] select-none">
        <BucketLabel color={dotColor} label={label} />
        <CountBadge count={count} cls={badgeCls} />
      </summary>
      <div className={`border-t ${borderCls} px-3 py-2 space-y-2`}>
        {children}
      </div>
    </details>
  )
}

/** Inline list of field-level changes (for changedClean + reopened). A recode
 *  (same store, new code in the chart) leads the list: it is not an import
 *  field, so it never appears in `changes`. */
function FieldChangeList({ changes, recode }: { changes: FieldChange[]; recode?: CodeChange }) {
  if (changes.length === 0 && !recode) return null
  return (
    <ul className="mt-1 space-y-0.5 border-l-2 border-gray-200 pl-3">
      {recode && (
        <li className="text-xs text-gray-600">
          <span className="font-medium text-gray-500">Code</span>
          {': '}
          <span className="text-gray-400 line-through">{recode.from}</span>
          {' → '}
          <span className="text-gray-800">{recode.to}</span>
        </li>
      )}
      {changes.map((c) => (
        <li key={c.field} className="text-xs text-gray-600">
          <span className="font-medium text-gray-500">{IMPORT_FIELD_LABELS[c.field]}</span>
          {': '}
          <span className="text-gray-400 line-through">{c.from ?? '—'}</span>
          {' → '}
          <span className="text-gray-800">{c.to ?? '—'}</span>
        </li>
      ))}
    </ul>
  )
}

/** A column the file did not carry. One banner per column — this is the whole
 *  point of the feature: it must read as "the column vanished", never as N
 *  individual row edits. */
function ColumnDropBanner({ columns }: { columns: ColumnBlanking[] }) {
  const absent = columns.filter((c) => c.status === 'absent')
  if (absent.length === 0) return null
  return (
    <div className="space-y-2 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800" role="alert">
      {absent.map((c) => (
        <div key={c.field}>
          <p>
            <strong>{IMPORT_FIELD_LABELS[c.field]} is missing from this file.</strong>{' '}
            {c.hadValue === 0
              ? 'No stores currently hold a value for it, so nothing was lost — but the column is gone from the export.'
              : `${c.blanked} store${c.blanked === 1 ? '' : 's'} kept the value ${c.blanked === 1 ? 'it' : 'they'} already had — nothing was blanked.`}
            {' '}The column has to come back in McDonald&apos;s export template; re-uploading the same file won&apos;t fix it.
          </p>
          {c.alsoMissingLastImport && (
            <p className="mt-0.5 text-xs font-medium text-red-700">
              Also missing from the {c.previousQuarter ?? 'previous'} import.
            </p>
          )}
        </div>
      ))}
    </div>
  )
}

/** A tab whose columns no longer line up. Deliberately leads with what was
 *  PROTECTED — nothing imported, nothing closed — because the reflex on reading
 *  "skipped" is to assume data was lost. The ask is a template fix at source. */
function LayoutSuspectBanner({ sheets }: { sheets: LayoutSuspectSheet[] }) {
  if (sheets.length === 0) return null
  return (
    <div className="space-y-2 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800" role="alert">
      {sheets.map((s) => (
        <div key={s.sheet}>
          <p>
            <strong>The “{s.sheet}” tab’s columns don’t line up.</strong>{' '}
            {s.malformed} of {s.checked} stores had a contact number or email in the wrong column, which usually means a
            column was inserted in McDonald&apos;s export template.
          </p>
          <p className="mt-0.5">
            All <strong>{s.storeCount}</strong> stores on that tab were skipped — nothing from it was imported, and none
            of them will be closed. Every other tab imported normally.
          </p>
        </div>
      ))}
    </div>
  )
}

/** The file was saved before the live store data: applying it would roll stores back. Leads with the two
 *  dates so the operator can see for themselves, then asks for an explicit acknowledgement (the same checkbox
 *  pattern as the close confirmation). The commit refuses without it, and the Confirm button waits for it. */
function OlderFileBanner({ older, confirmed, onConfirm, canEdit }: {
  older: NonNullable<ImportPlan['olderFile']>; confirmed: boolean; onConfirm: (v: boolean) => void; canEdit: boolean
}) {
  return (
    <div className="space-y-2 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800" role="alert">
      <p>
        <strong>This file looks older than the stores already in the system.</strong>{' '}
        It was saved on <PhtDate instant={older.fileSavedAt} />; the live store list was last updated{' '}
        {older.liveBasis === 'manual-edit'
          ? <>by a manual edit on <PhtDate instant={older.liveAsOf} /></>
          : <>from an import dated <PhtDate instant={older.liveAsOf} /></>}
        . Applying it would roll stores back.
      </p>
      {canEdit && (
        <label className="flex cursor-pointer items-center gap-2 rounded-md border border-red-300 bg-white px-3 py-2 text-sm text-red-700">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => onConfirm(e.target.checked)}
            className="h-4 w-4 rounded border-red-300 accent-red-600"
          />
          I know this file is older
        </label>
      )}
    </div>
  )
}

/** Blanks in a column the file DID carry — ambiguous, so opt-in per field. */
function PartialBlankRow({
  col, checked, busy, onToggle, canEdit,
}: { col: ColumnBlanking; checked: boolean; busy: boolean; onToggle: (v: boolean) => void; canEdit: boolean }) {
  return (
    <div className="space-y-1">
      <div className="text-sm text-gray-700">
        <span className="font-medium">{IMPORT_FIELD_LABELS[col.field]}</span>
        {` — blank for ${col.blanked} of the ${col.hadValue} store${col.hadValue === 1 ? '' : 's'} that have one`}
      </div>
      <ul className="border-l-2 border-gray-200 pl-3 text-xs text-gray-600">
        {col.stores.map((s) => (
          <li key={`${s.code}|${s.name}`}>
            <span className="font-mono text-gray-500">{s.code}</span>
            <span className="mx-1.5 text-gray-300" aria-hidden>·</span>
            {s.name}
          </li>
        ))}
        {col.blanked > col.stores.length && (
          <li className="text-gray-400">…and {col.blanked - col.stores.length} more</li>
        )}
      </ul>
      {canEdit && (
        <label className="flex cursor-pointer items-center gap-2 text-sm text-gray-700">
          <input
            type="checkbox" checked={checked} disabled={busy}
            onChange={(e) => onToggle(e.target.checked)}
            className="h-4 w-4 rounded border-gray-300 accent-blue-600"
          />
          Apply {col.blanked === 1 ? 'this blank' : `these ${col.blanked} blanks`} (clear the value)
        </label>
      )}
    </div>
  )
}

/** Hint under a new store that takes the code of a closed store (or one this import closes). */
function ReusedCodeHint({ reuses, code }: { reuses: ReusedCode; code: string }) {
  const who = reuses.detachmentName ? `${reuses.detachmentName}'s` : 'the linked detachment\'s'
  return (
    <p className="mt-0.5 text-xs text-amber-700">
      Uses code {code}, last used by {reuses.store_name} ({reuses.closedAlready ? 'closed' : 'closed by this import'}).
      {reuses.detachmentId && ` If it is the same site, re-link ${who} store in Reconcile after importing.`}
    </p>
  )
}

/** Pill shown when a row has been revised (added or edited). */
function RevisedPill({ added }: { added: boolean }) {
  return (
    <span className={`ml-2 rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${
      added ? 'border-green-300 bg-green-100 text-green-700' : 'border-blue-300 bg-blue-100 text-blue-700'}`}>
      {added ? 'Added' : 'Edited'}
    </span>
  )
}

/** Edit + Remove buttons shown on actionable rows; `toggle` adds the import-as-new-store switch. */
function RowActions({ storeName, busy, onEdit, onRemove, toggle }: {
  storeName: string; busy: boolean; onEdit: () => void; onRemove: () => void
  toggle?: { label: string; aria: string; onClick: () => void }
}) {
  return (
    <span className="ml-2 inline-flex gap-1">
      <button type="button" disabled={busy} onClick={onEdit} aria-label={`Edit ${storeName}`}
        className="rounded border border-gray-300 px-1.5 py-0.5 text-[11px] text-gray-600 hover:bg-gray-50 disabled:opacity-40">Edit</button>
      <button type="button" disabled={busy} onClick={onRemove} aria-label={`Remove ${storeName}`}
        className="rounded border border-gray-300 px-1.5 py-0.5 text-[11px] text-gray-600 hover:bg-gray-50 disabled:opacity-40">Remove</button>
      {toggle && (
        <button type="button" disabled={busy} onClick={toggle.onClick} aria-label={toggle.aria}
          className="rounded border border-gray-300 px-1.5 py-0.5 text-[11px] text-gray-600 hover:bg-gray-50 disabled:opacity-40">{toggle.label}</button>
      )}
    </span>
  )
}

/** "Import as new store" on a row paired by recode / rename (file key = the row to force). */
function pairedToggle(
  r: { fileKey?: string; pairedBy?: 'recode' | 'rename'; row: NormalizedStoreRow },
  onRevise: (op: RevisionOp) => void,
) {
  if (!r.fileKey || !r.pairedBy) return undefined
  const key = r.fileKey
  return {
    label: 'Import as new store',
    aria: `Import ${r.row.store_name} as new store`,
    onClick: () => onRevise({ type: 'asNew', key, on: true }),
  }
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

export default function DiffPreview({
  plan, decisions, onDecision, confirmClose, onConfirmClose, onRevise, busy, revisedKeys,
  blanksApplied, onApplyBlanks, canEdit = false, confirmOlder = false, onConfirmOlder, payloadRev = 0,
}: {
  plan: ImportPlan
  decisions: Map<string, 'mine' | 'file'>
  onDecision: (key: string, take: 'mine' | 'file') => void
  confirmClose: boolean
  onConfirmClose: (v: boolean) => void
  onRevise: (op: RevisionOp, onSuccess?: () => void) => void
  busy: boolean
  revisedKeys: Set<string>
  blanksApplied: Set<ImportField>
  onApplyBlanks: (field: ImportField, apply: boolean) => void
  /** Classification write axis for 'reports-sa', computed server-side and
   *  threaded down — never re-derived here. Defaults to false so an
   *  unthreaded caller fails closed. */
  canEdit?: boolean
  /** Acknowledgement for plan.olderFile; the parent keeps Confirm disabled until it is true. */
  confirmOlder?: boolean
  onConfirmOlder?: (v: boolean) => void
  /** The payload revision this preview shows: an open row editor belongs to one revision and closes when it moves. */
  payloadRev?: number
}) {
  // An editor seeds its fields once, and the rescue form is addressed by warning position: after another tab's revision both would act on a preview that
  // is gone. So an editor opened on an earlier revision reads as closed (no effect, no flash of the stale form).
  const [editingAt, setEditingAt] = useState<{ rev: number; what: { kind: 'edit'; key: string } | { kind: 'rescue'; warningIndex: number } } | null>(null)
  const editing = editingAt && editingAt.rev === payloadRev ? editingAt.what : null
  const setEditing = (what: { kind: 'edit'; key: string } | { kind: 'rescue'; warningIndex: number } | null) => setEditingAt(what && { rev: payloadRev, what })

  const newCount = plan.newRows.length
  const changedCount = plan.changedClean.length
  const conflictCount = plan.changedConflict.length
  const closedCount = plan.closed.length
  const reopenedCount = plan.reopened.length
  // Same store under a new chart code — matched to its existing record, not closed + re-added.
  const recodedCount = [...plan.changedClean, ...plan.changedConflict, ...plan.reopened].filter((r) => r.recode).length
  const warnCount = plan.warnings.length
  const unchangedCount = plan.unchangedCount
  const absentColumns = plan.columnBlanking.filter((c) => c.status === 'absent')
  const partialColumns = plan.columnBlanking.filter((c) => c.status === 'partial')
  const suspectSheets = plan.layoutSuspectSheets

  return (
    <div className="space-y-4">

      {/* ── Counts strip ─────────────────────────────────────────────────── */}
      <div className="flex flex-wrap gap-2" aria-label="Import summary">
        {newCount > 0 && (
          <span className={`${pillBase} bg-green-50 border-green-200 text-green-700`}>
            {newCount} new
          </span>
        )}
        {changedCount > 0 && (
          <span className={`${pillBase} bg-blue-50 border-blue-200 text-blue-700`}>
            {changedCount} changed
          </span>
        )}
        {conflictCount > 0 && (
          <span className={`${pillBase} bg-amber-50 border-amber-200 text-amber-700`}>
            {conflictCount} needs review
          </span>
        )}
        {closedCount > 0 && (
          <span className={`${pillBase} bg-red-50 border-red-200 text-red-600`}>
            {closedCount} closed
          </span>
        )}
        {reopenedCount > 0 && (
          <span className={`${pillBase} bg-purple-50 border-purple-200 text-purple-700`}>
            {reopenedCount} reopened
          </span>
        )}
        {recodedCount > 0 && (
          <span className={`${pillBase} bg-indigo-50 border-indigo-200 text-indigo-700`}>
            {recodedCount} recoded
          </span>
        )}
        {absentColumns.length > 0 && (
          <span className={`${pillBase} bg-red-100 border-red-300 text-red-700`}>
            {absentColumns.length} column{absentColumns.length === 1 ? '' : 's'} missing
          </span>
        )}
        {suspectSheets.length > 0 && (
          <span className={`${pillBase} bg-red-100 border-red-300 text-red-700`}>
            {suspectSheets.length} tab{suspectSheets.length === 1 ? '' : 's'} skipped
          </span>
        )}
        {warnCount > 0 && (
          <span className={`${pillBase} bg-orange-50 border-orange-200 text-orange-700`}>
            {warnCount} warnings
          </span>
        )}
        <span className={`${pillBase} bg-gray-100 border-gray-200 text-gray-500`}>
          {unchangedCount} unchanged
        </span>
      </div>

      {plan.olderFile && <OlderFileBanner older={plan.olderFile} confirmed={confirmOlder} onConfirm={(v) => onConfirmOlder?.(v)} canEdit={canEdit} />}
      <ColumnDropBanner columns={plan.columnBlanking} />
      <LayoutSuspectBanner sheets={suspectSheets} />

      {/* ── Tier-1 banner: partial file → closures paused ───────────────── */}
      {plan.completeness.closuresPaused && (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800" role="alert">
          This file looks partial (parsed {plan.completeness.parsedPresent} of {plan.completeness.currentActive}).
          Closures are paused; new and changed updates still apply.
        </div>
      )}

      {/* ── Collapsible buckets ───────────────────────────────────────────── */}
      <div className="space-y-3">

        {/* New */}
        <Section
          label="New stores" count={newCount}
          dotColor="bg-green-500" badgeCls="bg-green-100 border-green-200 text-green-700"
          borderCls="border-green-200" bgCls="bg-green-50/30"
          defaultOpen
        >
          {plan.newRows.map((r) => (
            <div key={r.key} className="text-sm text-gray-700">
              {editing?.kind === 'edit' && editing.key === r.key ? (
                <RowEditForm initial={r.row} busy={busy} canEdit={canEdit}
                  onSubmit={(row: NormalizedStoreRow) => onRevise({ type: 'edit', key: r.key, patch: row }, () => setEditing(null))}
                  onCancel={() => setEditing(null)} />
              ) : (
                <>
                <div className="flex flex-wrap items-center">
                  <span className="font-mono text-xs text-gray-500">{r.row.store_code}</span>
                  <span className="mx-1.5 text-gray-300" aria-hidden>·</span>
                  <span>{r.row.store_name}</span>
                  {revisedKeys.has(r.key) && <RevisedPill added />}
                  {canEdit && (
                    <RowActions storeName={r.row.store_name} busy={busy}
                      onEdit={() => setEditing({ kind: 'edit', key: r.key })}
                      onRemove={() => onRevise({ type: 'remove', key: r.key })}
                      toggle={r.forcedNew ? {
                        label: `Pair with ${r.pairableWith?.store_name ?? 'the existing store'} again`,
                        aria: `Pair ${r.row.store_name} with ${r.pairableWith?.store_name ?? 'the existing store'} again`,
                        onClick: () => onRevise({ type: 'asNew', key: r.key, on: false }),
                      } : undefined} />
                  )}
                </div>
                {r.reusesCodeOf && <ReusedCodeHint reuses={r.reusesCodeOf} code={r.row.store_code} />}
                </>
              )}
            </div>
          ))}
        </Section>

        {/* Changed (clean — no manually_edited conflict) */}
        <Section
          label="Changed" count={changedCount}
          dotColor="bg-blue-500" badgeCls="bg-blue-100 border-blue-200 text-blue-700"
          borderCls="border-blue-200" bgCls="bg-blue-50/30"
          defaultOpen={changedCount <= 5}
        >
          {plan.changedClean.map((r) => (
            <div key={r.key}>
              {editing?.kind === 'edit' && editing.key === r.key ? (
                <RowEditForm initial={r.row} busy={busy} canEdit={canEdit}
                  onSubmit={(row: NormalizedStoreRow) => onRevise({ type: 'edit', key: r.fileKey ?? r.key, patch: row }, () => setEditing(null))}
                  onCancel={() => setEditing(null)} />
              ) : (
                <>
                  <div className="flex flex-wrap items-center text-sm text-gray-700">
                    <span className="font-mono text-xs text-gray-500">{r.row.store_code}</span>
                    <span className="mx-1.5 text-gray-300" aria-hidden>·</span>
                    <span>{r.row.store_name}</span>
                    {revisedKeys.has(r.fileKey ?? r.key) && <RevisedPill added={false} />}
                    {canEdit && (
                      <RowActions storeName={r.row.store_name} busy={busy}
                        onEdit={() => setEditing({ kind: 'edit', key: r.key })}
                        onRemove={() => onRevise({ type: 'remove', key: r.fileKey ?? r.key })}
                        toggle={pairedToggle(r, onRevise)} />
                    )}
                  </div>
                  <FieldChangeList changes={r.changes} recode={r.recode} />
                </>
              )}
            </div>
          ))}
        </Section>

        {/* Needs review (changedConflict — manually_edited && has changes) */}
        <Section
          label="Needs review" count={conflictCount}
          dotColor="bg-amber-500" badgeCls="bg-amber-100 border-amber-200 text-amber-700"
          borderCls="border-amber-200" bgCls="bg-amber-50/30"
          defaultOpen
        >
          {plan.changedConflict.map((r) => {
            const choice = decisions.get(r.key) ?? 'mine'
            return (
              <div key={r.key} className="rounded-md border border-amber-200 bg-white p-3 space-y-3">
                {/* Row header + row-level decision */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-sm text-gray-800">
                    <span className="font-mono text-xs text-gray-500">{r.row.store_code}</span>
                    <span className="mx-1.5 text-gray-300" aria-hidden>·</span>
                    <span className="font-medium">{r.row.store_name}</span>
                    {revisedKeys.has(r.fileKey ?? r.key) && <RevisedPill added={false} />}
                    {canEdit && (
                      <RowActions storeName={r.row.store_name} busy={busy}
                        onEdit={() => setEditing({ kind: 'edit', key: r.key })}
                        onRemove={() => onRevise({ type: 'remove', key: r.fileKey ?? r.key })}
                        toggle={pairedToggle(r, onRevise)} />
                    )}
                  </div>
                  {canEdit && (
                    <div className="flex gap-1.5" role="group" aria-label="Conflict resolution">
                      <button
                        type="button"
                        aria-pressed={choice === 'mine'}
                        onClick={() => onDecision(r.key, 'mine')}
                        disabled={busy}
                        className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-40 ${
                          choice === 'mine'
                            ? 'border-gray-700 bg-gray-800 text-white'
                            : 'border-gray-300 text-gray-600 hover:bg-gray-50'
                        }`}
                      >
                        Keep mine
                      </button>
                      <button
                        type="button"
                        aria-pressed={choice === 'file'}
                        onClick={() => onDecision(r.key, 'file')}
                        disabled={busy}
                        className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-40 ${
                          choice === 'file'
                            ? 'border-blue-600 bg-blue-600 text-white'
                            : 'border-gray-300 text-gray-600 hover:bg-gray-50'
                        }`}
                      >
                        Take file
                      </button>
                    </div>
                  )}
                </div>

                {editing?.kind === 'edit' && editing.key === r.key ? (
                  <RowEditForm initial={r.row} busy={busy} canEdit={canEdit}
                    onSubmit={(row: NormalizedStoreRow) => onRevise({ type: 'edit', key: r.fileKey ?? r.key, patch: row }, () => setEditing(null))}
                    onCancel={() => setEditing(null)} />
                ) : (
                  /* Per-field comparison */
                  <div className="space-y-1.5">
                    {r.recode && (
                      <div className="text-xs text-gray-600">
                        <span className="font-medium text-gray-500">Code</span>
                        {': '}
                        <span className="text-gray-400 line-through">{r.recode.from}</span>
                        {' → '}
                        <span className="text-gray-800">{r.recode.to}</span>
                        <span className="ml-1.5 text-gray-400">(applied either way — it only tracks which chart row is this store)</span>
                      </div>
                    )}
                    {r.changes.map((c) => (
                      <div key={c.field} className="grid grid-cols-[120px_1fr_1fr] gap-2 text-xs items-start">
                        <span className="pt-1 font-medium text-gray-500 truncate">{IMPORT_FIELD_LABELS[c.field]}</span>
                        <div className={`rounded px-2 py-1.5 ${choice === 'mine' ? 'ring-1 ring-gray-400 bg-gray-50' : 'bg-gray-50'}`}>
                          <div className="text-[10px] font-medium text-gray-400 mb-0.5">Mine (current)</div>
                          <div className={`break-all ${choice === 'mine' ? 'text-gray-800' : 'text-gray-400'}`}>{c.from ?? '—'}</div>
                        </div>
                        <div className={`rounded px-2 py-1.5 ${choice === 'file' ? 'ring-1 ring-blue-400 bg-blue-50' : 'bg-gray-50'}`}>
                          <div className="text-[10px] font-medium text-gray-400 mb-0.5">File (new)</div>
                          <div className={`break-all ${choice === 'file' ? 'text-gray-800' : 'text-gray-400'}`}>{c.to ?? '—'}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )
          })}
        </Section>

        {/* Reopened */}
        <Section
          label="Reopened" count={reopenedCount}
          dotColor="bg-purple-500" badgeCls="bg-purple-100 border-purple-200 text-purple-700"
          borderCls="border-purple-200" bgCls="bg-purple-50/30"
          defaultOpen={reopenedCount <= 5}
        >
          {plan.reopened.map((r) => (
            <div key={r.key}>
              {editing?.kind === 'edit' && editing.key === r.key ? (
                <RowEditForm initial={r.row} busy={busy} canEdit={canEdit}
                  onSubmit={(row: NormalizedStoreRow) => onRevise({ type: 'edit', key: r.fileKey ?? r.key, patch: row }, () => setEditing(null))}
                  onCancel={() => setEditing(null)} />
              ) : (
                <>
                  <div className="flex flex-wrap items-center text-sm text-gray-700">
                    <span className="font-mono text-xs text-gray-500">{r.row.store_code}</span>
                    <span className="mx-1.5 text-gray-300" aria-hidden>·</span>
                    <span>{r.row.store_name}</span>
                    {revisedKeys.has(r.fileKey ?? r.key) && <RevisedPill added={false} />}
                    {canEdit && (
                      <RowActions storeName={r.row.store_name} busy={busy}
                        onEdit={() => setEditing({ kind: 'edit', key: r.key })}
                        onRemove={() => onRevise({ type: 'remove', key: r.fileKey ?? r.key })}
                        toggle={pairedToggle(r, onRevise)} />
                    )}
                  </div>
                  <FieldChangeList changes={r.changes} recode={r.recode} />
                </>
              )}
            </div>
          ))}
        </Section>

        {/* Closed — read-only, no Edit/Remove actions */}
        <Section
          label="Closed" count={closedCount}
          dotColor="bg-red-400" badgeCls="bg-red-100 border-red-200 text-red-600"
          borderCls="border-red-200" bgCls="bg-red-50/30"
          defaultOpen={closedCount <= 5}
        >
          {plan.closed.map((r) => (
            <div key={r.key} className="text-sm text-gray-700">
              <span className="font-mono text-xs text-gray-500">{r.store_code}</span>
              <span className="mx-1.5 text-gray-300" aria-hidden>·</span>
              <span>{r.store_name}</span>
            </div>
          ))}
          {canEdit && plan.completeness.closeConfirmRequired && (
            <label className="mt-1 flex cursor-pointer items-center gap-2 rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-700">
              <input
                type="checkbox"
                checked={confirmClose}
                onChange={(e) => onConfirmClose(e.target.checked)}
                className="h-4 w-4 rounded border-red-300 accent-red-600"
              />
              Yes, close these {closedCount} stores
            </label>
          )}
        </Section>

        {/* Blanks in a column the file DID carry — opt-in, default off */}
        <Section
          label="Blanks not applied" count={partialColumns.length}
          dotColor="bg-yellow-500" badgeCls="bg-yellow-100 border-yellow-200 text-yellow-700"
          borderCls="border-yellow-200" bgCls="bg-yellow-50/30"
        >
          {partialColumns.map((c) => (
            <PartialBlankRow
              key={c.field} col={c} busy={busy}
              checked={blanksApplied.has(c.field)}
              onToggle={(v) => onApplyBlanks(c.field, v)}
              canEdit={canEdit}
            />
          ))}
        </Section>

        {/* Warnings — inline rescue form */}
        <Section
          label="Parse warnings" count={warnCount}
          dotColor="bg-orange-500" badgeCls="bg-orange-100 border-orange-200 text-orange-700"
          borderCls="border-orange-200" bgCls="bg-orange-50/30"
        >
          {plan.warnings.map((w, i) => (
            <div key={`${w.rowRef}:${i}`} className="text-sm">
              {editing?.kind === 'rescue' && editing.warningIndex === i ? (
                <RowEditForm initial={{}} busy={busy} canEdit={canEdit}
                  onSubmit={(row: NormalizedStoreRow) => onRevise({ type: 'rescue', warningIndex: i, row }, () => setEditing(null))}
                  onCancel={() => setEditing(null)} />
              ) : (
                <div className="flex flex-wrap items-center gap-1">
                  <span className="font-medium text-gray-700">{w.rowRef}</span>
                  <span className="text-gray-400">—</span>
                  <span className="text-gray-600">{w.reason}</span>
                  {w.raw && <code className="rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-500 break-all">{w.raw}</code>}
                  {canEdit && w.rescuable !== false && (
                    <button type="button" disabled={busy} onClick={() => setEditing({ kind: 'rescue', warningIndex: i })}
                      className="rounded border border-gray-300 px-1.5 py-0.5 text-[11px] text-gray-600 hover:bg-gray-50 disabled:opacity-40">
                      Fix / add as row
                    </button>
                  )}
                </div>
              )}
            </div>
          ))}
        </Section>

      </div>
    </div>
  )
}
