// components/movements/GuardMovementFilterControls.tsx
//
// Shared, URL-driven filter controls for the Guard Movement tabs that DON'T
// render through QueuePageShell (Out Guards, New Guards, Report, Borrowed).
// It owns the URL state (debounced search + detachment pick → router.replace)
// and renders the same stateless <FilterBar> the Queue tab uses, so every tab
// gets the identical auto-applying search box + type-ahead DetachmentPicker.
//
// The Queue and Records tabs keep their own richer shells (QueuePageShell /
// RecordsFilterBar) — this is only for the plain tabs that previously had a
// GET <form> + Search button, a bare <select>, or no filter at all.

'use client'

import { useTransition } from 'react'
import { useSearchParams } from 'next/navigation'
import type { ReactNode } from 'react'
import FilterBar from '@/components/admin/queue-page/FilterBar'
import { useUrlParams } from '@/lib/use-url-params'
import type { DetachmentSearchOpts } from '@/lib/detachment-search'

type Props = {
  /** Render the debounced name/code search box. */
  showSearch?: boolean
  searchPlaceholder?: string
  /** Render the type-ahead DetachmentPicker. */
  showDetachment?: boolean
  detLabel?: string
  /** Passed to the picker's search (default = active-only). */
  detSearchOpts?: DetachmentSearchOpts
  /** Extra controls (e.g. Out Guards' "no movement on file" toggle). Must be a
   *  client component that owns its own URL param — this wrapper only manages
   *  `q` + `det`. */
  extraSlots?: ReactNode
  /** Params to delete (reset to page 1) whenever a filter changes. Tabs that
   *  paginate per-section pass their page-param names here. */
  resetParams?: string[]
  /** MRU key for the DetachmentPicker's "recently picked" quick-chips. Shared
   *  across the Guard Movement filter tabs so a recently-used site is one tap
   *  away everywhere. */
  recentKey?: string
}

export default function GuardMovementFilterControls({
  showSearch = true,
  searchPlaceholder = 'Search name or code…',
  showDetachment = true,
  detLabel = 'Detachment',
  detSearchOpts,
  extraSlots,
  resetParams = [],
  recentKey = 'gm-filter',
}: Props) {
  const sp = useSearchParams()
  const { writeParams } = useUrlParams()
  const [isPending, startTransition] = useTransition()

  const q = sp.get('q') ?? ''
  const det = sp.get('det')

  function pushParam(key: string, value: string | null) {
    startTransition(() => {
      writeParams((next) => {
        if (value) next.set(key, value)
        else next.delete(key)
        for (const p of resetParams) next.delete(p)
      })
    })
  }

  const activeFilterCount = (q ? 1 : 0) + (det ? 1 : 0)

  return (
    <FilterBar
      search={showSearch ? { placeholder: searchPlaceholder, defaultValue: q } : undefined}
      detachmentPicker={
        showDetachment
          ? { detLabel, detSubLabel: '', clearable: true, searchOpts: detSearchOpts, recentKey }
          : undefined
      }
      extraSlots={extraSlots}
      searchValue={q}
      onSearchChange={(v) => pushParam('q', v || null)}
      detachmentId={det}
      onDetachmentChange={(id) => pushParam('det', id)}
      loading={isPending}
      activeFilterCount={activeFilterCount}
    />
  )
}
