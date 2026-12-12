'use client'

import { useMemo, useState } from 'react'
import { RECON_CLASSIFICATIONS, CLASSIFICATION_LABELS, type ReconRow, type StoreLite, type ReconClassification } from './types'
import { EAGLEWATCH_AGENCY } from '@/lib/mcdo-stores/constants'
import { closedStoreLinkable } from '@/lib/mcdo-stores/closed-store-link'
import { StatusPill, GuardsLine, StoreStatus } from './ReconcileBits'
import { PhtDate } from '@/components/datetime/PhtDate'

const bandPill: Record<'high' | 'medium' | 'low', string> = {
  high: 'bg-green-50 text-green-700 border-green-200',
  medium: 'bg-amber-50 text-amber-700 border-amber-200',
  low: 'bg-gray-100 text-gray-500 border-gray-200',
}

export default function ReconRowCard({
  row, active, canEdit, pending, asOf, unlinkedStores, closedStores, onFocus, onConfirm, onClassify,
}: {
  row: ReconRow; active: boolean; canEdit: boolean; pending: boolean; asOf: string
  unlinkedStores: StoreLite[]
  closedStores: StoreLite[]
  onFocus: () => void
  onConfirm: (store: StoreLite) => void
  onClassify: (c: ReconClassification) => void
}) {
  const [manual, setManual] = useState('')
  const isRoving = /roving/i.test(row.detachment.name)
  const manualMatches = useMemo(() => {
    const needle = manual.trim().toLowerCase()
    if (!needle) return []
    // A closed store is offered when every held / approved-unsent UIR of the post happened on or before its closure day.
    const latest = row.latestUnsentDay
    const closedOffers = latest
      ? closedStores.filter((s) => s.closed_at && closedStoreLinkable(s.closed_at, [latest], { allowNoIncidents: false }))
      : []
    return [...unlinkedStores, ...closedOffers]
      .filter((s) => `${s.store_name} ${s.store_code}`.toLowerCase().includes(needle))
      .slice(0, 8)
  }, [manual, unlinkedStores, closedStores, row.latestUnsentDay])

  return (
    <div
      onMouseEnter={onFocus}
      className={`rounded-lg border bg-white p-3 ${active ? 'border-blue-400 ring-1 ring-blue-200' : 'border-gray-200'}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="font-medium text-gray-900">{row.detachment.name}</span>
            <StatusPill status={row.detachment.status} />
            {isRoving && <span className="rounded bg-purple-50 px-1.5 py-0.5 text-[10px] text-purple-700">roving?</span>}
            {(row.heldCount ?? 0) > 0 && (
              <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">
                {row.heldCount} approved UIR{row.heldCount === 1 ? '' : 's'} held — not linked
              </span>
            )}
          </div>
          <div className="text-xs text-gray-500">
            {[row.detachment.city, row.detachment.area].filter(Boolean).join(' · ') || '—'}
            {row.saName && <> · SA: {row.saName}</>}
          </div>
          <GuardsLine status={row.detachment.status} coverage={row.coverage} asOf={asOf} />
        </div>
        {canEdit && (
          <div className="flex flex-wrap gap-1">
            {RECON_CLASSIFICATIONS.map((c) => (
              <button key={c} type="button" disabled={pending} onClick={() => onClassify(c)}
                className="rounded border border-gray-300 px-2 py-1 text-xs text-gray-600 hover:bg-gray-50 disabled:opacity-40">
                {CLASSIFICATION_LABELS[c]}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Candidates */}
      <div className="mt-3 space-y-1.5">
        {row.candidates.length === 0 && (
          <p className="text-xs text-gray-400">No suggested store — use manual search below.</p>
        )}
        {row.candidates.map((c, idx) => (
          <div key={c.store.id}
            className={`flex items-center justify-between rounded-md border px-3 py-1.5 ${idx === 0 && c.band === 'high' && !c.store.closed_at ? 'border-green-300 bg-green-50/40' : 'border-gray-200'}`}>
            <div className="min-w-0 text-sm">
              <span className="font-medium text-gray-900">{c.store.store_name}</span>
              <span className="ml-2 font-mono text-xs text-gray-500">{c.store.store_code}</span>
              <span className="ml-2 text-xs text-gray-500">
                {[c.store.region, c.store.pc].filter(Boolean).join(' / ')}
                {c.store.agency && c.store.agency !== EAGLEWATCH_AGENCY && <> · {c.store.agency}</>}
              </span>
              {c.store.closed_at && (
                <span className="ml-2"><StoreStatus closedAt={c.store.closed_at} /></span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <span className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${bandPill[c.band]}`}>{c.score}</span>
              {canEdit && (
                <button type="button" disabled={pending} onClick={() => onConfirm(c.store)}
                  className="rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-40">
                  Confirm
                </button>
              )}
            </div>
          </div>
        ))}
      </div>

      {/* Manual store search */}
      {canEdit && (
        <div className="mt-2">
          <input value={manual} onChange={(e) => setManual(e.target.value)}
            placeholder="Manual: search any unlinked store…"
            className="h-8 w-full max-w-md rounded-md border border-gray-300 px-2 text-sm" />
          {manualMatches.length > 0 && (
            <div className="mt-1 max-w-md divide-y divide-gray-100 rounded-md border border-gray-200">
              {manualMatches.map((s) => (
                <button key={s.id} type="button" disabled={pending}
                  onClick={() => { setManual(''); onConfirm(s) }}
                  className="flex w-full items-center justify-between px-3 py-1.5 text-left text-sm hover:bg-gray-50 disabled:opacity-40">
                  <span>
                    {s.store_name}
                    {s.closed_at && (
                      <span className="ml-2 rounded border border-red-200 bg-red-50 px-1.5 py-0.5 text-[10px] font-medium text-red-700">
                        Closed <PhtDate instant={s.closed_at} />
                      </span>
                    )}
                  </span>
                  <span className="font-mono text-xs text-gray-500">{s.store_code}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
