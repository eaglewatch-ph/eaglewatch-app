'use client'

import { CLASSIFICATION_LABELS, RECON_CLASSIFICATIONS, type LinkedRow, type ClassifiedRow, type StoreLite, type ReconClassification } from './types'
import Link from 'next/link'
import { StatusPill, GuardsLine, StoreStatus, STORES_HREF } from './ReconcileBits'
import RovingStoresEditor from './RovingStoresEditor'
import { linkedFlag, LINKED_FLAG_LABELS } from '@/lib/mcdo-stores/reconcile-view'

// The Stores page opens on a search for the store code; a closed store needs the closed-stores view.
const storeHref = (row: LinkedRow) =>
  `${STORES_HREF}?${new URLSearchParams({ q: row.store.store_code, ...(row.store.closed_at ? { status: 'closed' } : {}) }).toString()}`

const place = (d: { city: string | null; area: string | null }) => [d.city, d.area].filter(Boolean).join(' · ') || '—'

/** One linked detachment <-> store pair. Rows needing action carry a red/amber banner; Unlink is edit-only. */
export function LinkedRowCard({ row, canEdit, canOpenAdmin, pending, asOf, onUnlink }: {
  row: LinkedRow; canEdit: boolean; canOpenAdmin: boolean; pending: boolean; asOf: string; onUnlink: () => void
}) {
  const { flag, severe } = linkedFlag(row)
  const tone = flag ? (severe ? 'border-red-400 bg-red-50/40' : 'border-amber-300 bg-amber-50/30') : 'border-gray-200 bg-white'
  return (
    <div className={`rounded-lg border p-3 ${tone}`} data-testid="linked-row">
      {flag && (
        <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
          <p role="note" className={`text-xs font-medium ${severe ? 'text-red-700' : 'text-amber-800'}`}>
            {LINKED_FLAG_LABELS[flag]}{severe && ` — ${row.coverage.posted} guard${row.coverage.posted === 1 ? '' : 's'} still posted`}
          </p>
          {/* Where each side is fixed: the detachment's admin page (status), the store on the Stores page (closed / open). */}
          {canOpenAdmin && (
            <Link href={`/dashboard/admin/clients/detachments/${row.detachment.id}`} className="text-xs text-blue-700 hover:underline">Open detachment</Link>
          )}
          <Link href={storeHref(row)} className="text-xs text-blue-700 hover:underline">Find store in Stores</Link>
        </div>
      )}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-gray-900">{row.detachment.name}</span>
            <StatusPill status={row.detachment.status} />
          </div>
          <div className="text-xs text-gray-500">
            {place(row.detachment)}{row.saName && <> · SA: {row.saName}</>}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-gray-400" aria-hidden>↔</span>
            <span className="font-medium text-gray-900">{row.store.store_name}</span>
            <span className="font-mono text-xs text-gray-500">{row.store.store_code}</span>
            <span className="text-xs text-gray-500">{[row.store.region, row.store.pc].filter(Boolean).join(' / ')}</span>
            <StoreStatus closedAt={row.store.closed_at} />
          </div>
          <GuardsLine status={row.detachment.status} coverage={row.coverage} asOf={asOf} />
        </div>
        {canEdit && (
          <button type="button" disabled={pending} onClick={onUnlink} aria-label={`Unlink ${row.detachment.name}`}
            className="rounded border border-gray-300 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-40">
            Unlink
          </button>
        )}
      </div>
    </div>
  )
}

/** One classified post. Editors can move it to another class or back to the queue (a compare-and-set against the class shown). */
export function ClassifiedRowCard({ row, asOf, canEdit, canOpenHeld = false, pending, openStores, onChange, onEditRoving }: {
  row: ClassifiedRow; asOf: string; canEdit: boolean; canOpenHeld?: boolean; pending: boolean; openStores: StoreLite[]
  onChange: (to: ReconClassification | null) => void
  onEditRoving: (store: StoreLite, add: boolean) => void
}) {
  return (
    <div className="rounded-lg border border-gray-200 bg-white p-3" data-testid="classified-row">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-gray-900">{row.detachment.name}</span>
        <StatusPill status={row.detachment.status} />
        <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-600">{CLASSIFICATION_LABELS[row.classification]}</span>
      </div>
      <div className="text-xs text-gray-500">{place(row.detachment)}{row.note && <> · {row.note}</>}</div>
      <GuardsLine status={row.detachment.status} coverage={row.coverage} asOf={asOf} />
      {canEdit && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {RECON_CLASSIFICATIONS.filter((c) => c !== row.classification).map((c) => (
            <button key={c} type="button" disabled={pending} onClick={() => onChange(c)}
              aria-label={`Mark ${row.detachment.name} as ${CLASSIFICATION_LABELS[c]}`}
              className="rounded border border-gray-300 px-2 py-0.5 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-40">
              {CLASSIFICATION_LABELS[c]}
            </button>
          ))}
          <button type="button" disabled={pending} onClick={() => onChange(null)}
            aria-label={`Return ${row.detachment.name} to queue`}
            className="rounded border border-blue-300 px-2 py-0.5 text-xs font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-40">
            Return to queue
          </button>
        </div>
      )}
      {row.classification === 'roving' && (
        <RovingStoresEditor stores={row.rovingStores ?? []} openStores={openStores} heldCount={row.rovingPickHeld} canOpenHeld={canOpenHeld} canEdit={canEdit} pending={pending} onEdit={onEditRoving} />
      )}
    </div>
  )
}

export function UnlinkedStoreCard({ store }: { store: StoreLite }) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-blue-200 bg-white p-3 text-sm" data-testid="unlinked-store-row">
      <span className="font-medium text-gray-900">{store.store_name}</span>
      <span className="font-mono text-xs text-gray-500">{store.store_code}</span>
      <span className="text-xs text-gray-500">{[store.region, store.pc].filter(Boolean).join(' / ')}</span>
      <StoreStatus closedAt={null} />
    </div>
  )
}
