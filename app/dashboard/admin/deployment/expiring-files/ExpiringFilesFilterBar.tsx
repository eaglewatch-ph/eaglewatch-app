'use client'

// The page's two CROSS-TAB filters, rendered above the tab content on every
// tab. Before this existed the DetachmentPicker lived inside the All-records
// branch while `?detachment=` was ALSO read by the Missing-docs and
// Expiring-training slots — so a filter set on one tab silently narrowed two
// others with no control and no indication on screen.
//
// Everything else the page filters by (window / document type / guard status /
// lapsed age / free-text search) is a property of the record TABLE, not of the
// page, and stays inside the All-records tab (RecordsFilterBox, same look).

import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import FilterChipRow from './FilterChipRow'
import { activeFilterChips, COPY_FILTER_OPTIONS, resolveCopyParam } from './filter-params'
import { TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type CrossTabFilters = {
  detachment: string
  detachmentLabel: string
  guard: string
  guardLabel: string
  /** Active `?copy=` value; only meaningful (and only shown) when the bar renders the copy control. */
  copy?: string
}

export default function ExpiringFilesFilterBar({
  filters,
  onChange,
  showCopyFilter = false,
  showGuardFilter = true,
}: {
  filters: CrossTabFilters
  /** The All-records tab turns this on: a hard / soft copy status select (`?copy=`). Off elsewhere, where the filter does not apply. */
  showCopyFilter?: boolean
  /** Off on the Licences tab: that list is per detachment (the guard filter would be a control that does nothing there). */
  showGuardFilter?: boolean
  /** Writes through the parent's `useUrlParams` writer — the bar never touches
   *  the URL itself, so it cannot clobber a sibling control's in-flight write
   *  (see lib/use-url-params.ts). */
  onChange: (overrides: Record<string, string | null>) => void
}) {
  const chips = activeFilterChips({ ...filters, ...(showCopyFilter ? {} : { copy: undefined }), ...(showGuardFilter ? {} : { guard: '' }) })

  return (
    <div className="space-y-2 rounded-lg border bg-muted px-3 py-3">
      <div className={cn('grid gap-3', showGuardFilter && 'sm:grid-cols-2', showCopyFilter && 'lg:grid-cols-3')}>
        <div>
          <label className="mb-1 block text-xs font-medium text-muted-foreground">Detachment</label>
          <DetachmentPicker
            name="detachment-filter"
            defaultValue={filters.detachment}
            defaultLabel={filters.detachmentLabel}
            searchOpts={{ activeOnly: false }}
            placeholder="All detachments"
            onChange={(d) => onChange({ detachment: d?.id ?? null })}
          />
        </div>
        {showGuardFilter && (
        <div>
          <label className="mb-1 block text-xs font-medium text-muted-foreground">Guard</label>
          <EmployeePicker
            name="guard-filter"
            defaultValue={filters.guard}
            defaultLabel={filters.guardLabel}
            searchOpts={{ activeOnly: false }}
            placeholder="All guards"
            onChange={(e) => onChange({ guard: e?.id ?? null })}
          />
        </div>
        )}
        {showCopyFilter && (
          <div>
            <label htmlFor="copy-filter" className="mb-1 block text-xs font-medium text-muted-foreground">Hard / soft copy</label>
            <select
              id="copy-filter" value={resolveCopyParam({ copy: filters.copy }) ?? ''}
              onChange={(e) => onChange({ copy: e.currentTarget.value || null })}
              className={cn(TAP_SELECT_MD, 'w-full rounded-md border border-input bg-background px-2 text-base md:text-sm')}
            >
              <option value="">Any</option>
              {COPY_FILTER_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </div>
        )}
      </div>

      <FilterChipRow chips={chips} onChange={onChange} />
    </div>
  )
}
