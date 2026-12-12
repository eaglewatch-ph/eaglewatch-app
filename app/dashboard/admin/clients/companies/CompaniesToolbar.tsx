'use client'

import type { ClientGroup } from '@/types/master-lists'
import type { CompaniesFilter, CompaniesSort } from '@/lib/clients/companies-view'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

const FIELD = 'text-base md:text-sm border border-gray-300 rounded-lg px-3 py-1.5 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500'

/**
 * Search, group filter, sort, the "No Client ID: N" chip and the CSV button for the Companies list.
 * No state of its own: ClientsTable owns the filter and sort so the table, the chip and the CSV agree.
 */
export default function CompaniesToolbar({
  filter, onFilter, sort, onSort, groups, missingCount, onDownload, downloadDisabledReason, groupsUnavailable = false,
}: {
  filter: CompaniesFilter
  onFilter: (next: CompaniesFilter) => void
  sort: CompaniesSort
  onSort: (next: CompaniesSort) => void
  groups: ClientGroup[]
  /** Companies with no Client ID across the whole list (not the filtered rows). */
  missingCount: number
  onDownload: () => void
  /** Set when the CSV cannot be trusted (e.g. detachment counts failed to load): disables the button and shows this
   *  sentence next to it (visible text, not a tooltip only: touch screens have no hover). */
  downloadDisabledReason?: string
  /** The groups read failed: the group filter is off (its "No group" would match every company). */
  groupsUnavailable?: boolean
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <input
        type="search"
        aria-label="Search companies"
        placeholder="Search name, group or Client ID"
        value={filter.q}
        onChange={(e) => onFilter({ ...filter, q: e.target.value })}
        className={cn(TAP_MD, FIELD, 'w-full sm:w-72')}
      />
      <select
        aria-label="Filter by group"
        value={filter.groupId}
        onChange={(e) => onFilter({ ...filter, groupId: e.target.value })}
        disabled={groupsUnavailable}
        className={cn(TAP_SELECT_MD, FIELD, 'disabled:opacity-50')}
      >
        <option value="">All groups</option>
        <option value="none">No group</option>
        {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
      </select>
      <select
        aria-label="Sort companies"
        value={sort}
        onChange={(e) => onSort(e.target.value as CompaniesSort)}
        className={cn(TAP_SELECT_MD, FIELD)}
      >
        <option value="name">Name (A–Z)</option>
        <option value="client_number">Client ID</option>
      </select>
      {/* Shown while any company lacks an ID, and while the filter is on so it can always be turned off. */}
      {(missingCount > 0 || filter.missingOnly) && (
        <button
          type="button"
          aria-pressed={filter.missingOnly}
          onClick={() => onFilter({ ...filter, missingOnly: !filter.missingOnly })}
          className={cn(
            TAP_MD, 'rounded-full border px-3 text-sm font-medium',
            filter.missingOnly
              ? 'border-amber-400 bg-amber-100 text-amber-900'
              : 'border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100',
          )}
        >
          No Client ID: {missingCount}
        </button>
      )}
      <button
        type="button"
        onClick={onDownload}
        disabled={!!downloadDisabledReason}
        title={downloadDisabledReason}
        aria-describedby={downloadDisabledReason ? 'companies-csv-reason' : undefined}
        className={cn(TAP_MD, 'text-sm px-4 py-1.5 border border-gray-300 rounded-lg text-gray-700 hover:bg-gray-50 disabled:opacity-50')}
      >
        Download CSV
      </button>
      {downloadDisabledReason && <span id="companies-csv-reason" className="text-xs text-gray-600">{downloadDisabledReason}</span>}
    </div>
  )
}
