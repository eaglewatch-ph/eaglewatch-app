'use client'

import { useRouter, usePathname, useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { CATEGORY_LABEL } from '@/lib/sa-other/format'
import SaFilterSelect from '@/components/reports/SaFilterSelect'
import { TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'

interface FilterBarProps {
  saOptions: { id: string; name: string }[]
  isElevated: boolean
  initial: { category?: string; sa?: string; from?: string; to?: string }
}

export default function OtherActivitiesFilterBar({ saOptions, isElevated, initial }: FilterBarProps) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()

  function push(overrides: Record<string, string>) {
    const next = new URLSearchParams()
    const merged = {
      ...(initial.category ? { category: initial.category } : {}),
      ...(initial.sa       ? { sa: initial.sa }             : {}),
      ...(initial.from     ? { from: initial.from }         : {}),
      ...(initial.to       ? { to: initial.to }             : {}),
      ...overrides,
    }
    for (const [k, v] of Object.entries(merged)) if (v) next.set(k, v)
    // always reset to page 1 when filters change
    next.delete('page')
    router.push(`${pathname}?${next.toString()}`, { scroll: false })
  }

  const hasFilters = !!(initial.category || initial.sa || initial.from || initial.to)

  return (
    <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3">
      <div className="flex flex-wrap gap-3">
        {isElevated && (
          <div className="flex-1 min-w-[180px]">
            <label className="block text-xs font-medium text-gray-600 mb-1">Security Assistant</label>
            <SaFilterSelect
              value={initial.sa ?? ''}
              onChange={(id) => push({ sa: id })}
              options={saOptions}
              placeholder="All SA"
              emptyText="No matching SA."
              ariaLabel="Filter by Security Assistant"
              className="w-full"
            />
          </div>
        )}
        <div className="flex-1 min-w-[160px]">
          <label className="block text-xs font-medium text-gray-600 mb-1">Category</label>
          <select
            value={initial.category ?? ''}
            onChange={(e) => push({ category: e.target.value })}
            className={`w-full border border-gray-300 rounded-md px-3 text-[16px] leading-none bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_SELECT_ALWAYS}`}
          >
            <option value="" className="text-[16px]">All categories</option>
            {Object.entries(CATEGORY_LABEL).map(([val, label]) => (
              <option key={val} value={val} className="text-[16px]">{label}</option>
            ))}
          </select>
        </div>
        <div className="flex-1 min-w-[130px]">
          <label className="block text-xs font-medium text-gray-600 mb-1">From date</label>
          <input
            type="date"
            value={initial.from ?? ''}
            onChange={(e) => push({ from: e.target.value })}
            className={`w-full h-10 border border-gray-300 rounded-md px-3 text-base md:text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_ALWAYS}`}
          />
        </div>
        <div className="flex-1 min-w-[130px]">
          <label className="block text-xs font-medium text-gray-600 mb-1">To date</label>
          <input
            type="date"
            value={initial.to ?? ''}
            onChange={(e) => push({ to: e.target.value })}
            className={`w-full h-10 border border-gray-300 rounded-md px-3 text-base md:text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_ALWAYS}`}
          />
        </div>
      </div>
      {hasFilters && (
        <Link
          href={pathname}
          className={`text-sm text-gray-500 hover:text-gray-800 inline-flex items-center ${TAP_ALWAYS}`}
        >
          Reset filters
        </Link>
      )}
    </div>
  )
}
