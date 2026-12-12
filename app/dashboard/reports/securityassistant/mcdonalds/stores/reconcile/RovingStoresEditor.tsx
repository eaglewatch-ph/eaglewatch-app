'use client'

import { useMemo, useState } from 'react'
import Link from 'next/link'
import { heldHref, MCDO_SA_PATHS } from '@/lib/mcdo-form/routes'
import { PhtDate } from '@/components/datetime/PhtDate'
import type { StoreLite } from './types'

/**
 * "Stores this post covers": the McDonald's stores a roving post's reports may be sent to. The add search offers every open store that is not
 * already listed, whether or not it is linked to a post of its own (a store may be both). Presentational: the card's owner runs the action and
 * repaints `stores` from its result.
 */
export default function RovingStoresEditor({ stores, openStores, heldCount, canOpenHeld = false, canEdit, pending, onEdit }: {
  stores: StoreLite[]
  openStores: StoreLite[]
  /** Reports of this post held as "store not picked"; absent = none, or the read failed (nothing shown). */
  heldCount?: number
  /** The Held page is SA / admin only: other viewers (a supervisor edits this list) see the count as plain text, never a link that throws Forbidden. */
  canOpenHeld?: boolean
  canEdit: boolean
  pending: boolean
  onEdit: (store: StoreLite, add: boolean) => void
}) {
  const [search, setSearch] = useState('')
  const matches = useMemo(() => {
    const needle = search.trim().toLowerCase()
    if (!needle) return []
    const listed = new Set(stores.map((s) => s.id))
    return openStores
      .filter((s) => !listed.has(s.id) && `${s.store_name} ${s.store_code}`.toLowerCase().includes(needle))
      .slice(0, 8)
  }, [search, stores, openStores])

  return (
    <div className="mt-2 rounded-md border border-gray-200 bg-gray-50/60 p-2" data-testid="roving-stores">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-xs font-medium text-gray-700">Stores this post covers</span>
        {(heldCount ?? 0) > 0 && (canOpenHeld ? (
          <Link href={heldHref(MCDO_SA_PATHS.held, 'no_roving_pick')} className="text-xs text-blue-700 hover:underline">
            {heldCount} held: store not picked
          </Link>
        ) : (
          <span className="text-xs text-gray-700">{heldCount} held: store not picked</span>
        ))}
      </div>
      {stores.length === 0 ? (
        <p className="mt-1 text-xs text-gray-500">No stores yet: reports from this post are held until a store is picked.</p>
      ) : (
        <ul className="mt-1 space-y-1">
          {stores.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-medium text-gray-900">{s.store_name}</span>
              <span className="font-mono text-xs text-gray-500">{s.store_code}</span>
              {s.closed_at && (
                <span className="rounded border border-red-200 bg-red-50 px-1.5 py-0.5 text-[10px] font-medium text-red-700">
                  Closed <PhtDate instant={s.closed_at} />
                </span>
              )}
              {canEdit && (
                <button type="button" disabled={pending} onClick={() => onEdit(s, false)} aria-label={`Remove ${s.store_name}`}
                  className="rounded border border-gray-300 px-2 py-0.5 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-40">
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canEdit && (
        <div className="mt-2">
          <input value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search stores to add"
            placeholder="Add store: search by name or number…"
            className="h-8 w-full max-w-md rounded-md border border-gray-300 px-2 text-sm" />
          {matches.length > 0 && (
            <div className="mt-1 max-w-md divide-y divide-gray-100 rounded-md border border-gray-200 bg-white">
              {matches.map((s) => (
                <button key={s.id} type="button" disabled={pending} aria-label={`Add ${s.store_name} (${s.store_code})`}
                  onClick={() => { setSearch(''); onEdit(s, true) }}
                  className="flex w-full items-center justify-between px-3 py-1.5 text-left text-sm hover:bg-gray-50 disabled:opacity-40">
                  <span>{s.store_name}</span>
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
