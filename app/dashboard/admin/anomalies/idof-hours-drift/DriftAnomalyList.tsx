'use client'
// Client wrapper for the drift anomaly drill: pairs the read-only AnomalyListPage
// with the resolve flow. Builds storesByKey (`${detId}:${shift}`, the same key as
// AnomalyItem.id) so a per-row Resolve button gets the structured DriftingStore.
// Plain data crosses the RSC boundary from page.tsx; the function props are built here.
import { useMemo } from 'react'
import type { AnomalyItem } from '@/lib/dashboard/anomalies/types'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { BulkResolveDriftBanner, ResolveDriftRowButton } from '@/app/dashboard/admin/master-lists/stores/BulkResolveDrift'
import type { DriftingStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'

export default function DriftAnomalyList({
  title, subtitle, items, filename, page, perPage, stores, canResolve,
}: {
  title: string
  subtitle?: string
  items: AnomalyItem[]
  filename: string
  page: number
  perPage: number
  stores: DriftingStore[]
  canResolve: boolean
}) {
  const storesByKey = useMemo(
    () => new Map(stores.map((s) => [`${s.detachmentId}:${s.shift}`, s])),
    [stores],
  )
  return (
    <AnomalyListPage
      title={title}
      subtitle={subtitle}
      items={items}
      filename={filename}
      page={page}
      perPage={perPage}
      banner={canResolve && stores.length > 0
        ? <BulkResolveDriftBanner stores={stores} clientLabel="all clients" />
        : undefined}
      renderRowAction={canResolve
        ? (item) => {
            const s = storesByKey.get(item.id)
            return s ? <ResolveDriftRowButton store={s} /> : null
          }
        : undefined}
    />
  )
}
