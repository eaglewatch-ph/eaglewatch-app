'use client'

import { useSearchParams } from 'next/navigation'
import { useUrlParams } from '@/lib/use-url-params'
import SearchableSelect from '@/components/SearchableSelect'
import { buildStatusFilterOptions } from '@/lib/employees/status-filter-options'
import { BANDS, BAND_LABELS } from '@/lib/experience/constants'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

type Props = {
  detachments: { id: string; name: string }[]
  /** all granular status values for the specific-status dropdown */
  statuses: string[]
}

const SECTION_PAGE_PARAMS = ['all_page', 'in_process_page', 'active_page', 'temp_inactive_page', 'perm_inactive_page']

export default function EmployeeSecondaryFilters({ detachments, statuses }: Props) {
  const params = useSearchParams()
  const { writeParams } = useUrlParams()

  const det = params.get('det') ?? ''
  const status = params.get('status') ?? ''
  const reapplied = params.get('reapplied') === '1'
  const rehiredAwol = params.get('rehiredAwol') === '1'
  const medicalExpired = params.get('medicalExpired') === '1'
  const band = params.get('band') ?? ''

  function setParam(key: string, value: string | null) {
    writeParams((sp) => {
      if (value) sp.set(key, value)
      else sp.delete(key)
      for (const k of SECTION_PAGE_PARAMS) sp.delete(k)
    })
  }

  const statusOptions = buildStatusFilterOptions(statuses)

  return (
    <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center md:gap-2">
      <div className="min-w-[180px]">
        <SearchableSelect
          value={det}
          onChange={(v) => setParam('det', v || null)}
          options={detachments.map((d) => ({ value: d.id, label: d.name }))}
          placeholder="All Detachments"
        />
      </div>
      <div className="min-w-[160px]">
        <SearchableSelect
          value={status}
          onChange={(v) => setParam('status', v || null)}
          options={statusOptions}
          placeholder="All Statuses"
        />
      </div>
      <div className="min-w-[150px]">
        <SearchableSelect
          value={band}
          onChange={(v) => setParam('band', v || null)}
          options={BANDS.map((b) => ({ value: b, label: BAND_LABELS[b] }))}
          placeholder="All Experience"
        />
      </div>
      <label className={cn(TAP_MD, 'inline-flex items-center gap-1.5 text-sm text-gray-600 h-10 cursor-pointer whitespace-nowrap')}>
        {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
        <input
          type="checkbox"
          checked={reapplied}
          onChange={(e) => setParam('reapplied', e.currentTarget.checked ? '1' : null)}
          className="h-4 w-4 rounded border-gray-300"
        />
        Reapplied only
        <span
          className="text-gray-400 cursor-help"
          title="Show only employees with at least one previous guard_code (rehired after prior employment)."
        >
          ⓘ
        </span>
      </label>
      <label className={cn(TAP_MD, 'inline-flex items-center gap-1.5 text-sm text-gray-600 h-10 cursor-pointer whitespace-nowrap')}>
        {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
        <input
          type="checkbox"
          checked={rehiredAwol}
          onChange={(e) => setParam('rehiredAwol', e.currentTarget.checked ? '1' : null)}
          className="h-4 w-4 rounded border-gray-300"
        />
        Rehired after AWOL
        <span
          className="text-gray-400 cursor-help"
          title="Show only employees with permanent-AWOL history (sibling-expanded) who are currently back in play."
        >
          ⓘ
        </span>
      </label>
      <label className={cn(TAP_MD, 'inline-flex items-center gap-1.5 text-sm text-gray-600 h-10 cursor-pointer whitespace-nowrap')}>
        {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
        <input
          type="checkbox"
          checked={medicalExpired}
          onChange={(e) => setParam('medicalExpired', e.currentTarget.checked ? '1' : null)}
          className="h-4 w-4 rounded border-gray-300"
        />
        Medical expired
        <span
          className="text-gray-400 cursor-help"
          title="Show only employees whose Annual Physical Exam or Chest X-Ray has lapsed. Excludes docs with a renewal already submitted and awaiting verification, and terminal-status guards."
        >
          ⓘ
        </span>
      </label>
    </div>
  )
}
