'use client'

import { useRouter, usePathname, useSearchParams } from 'next/navigation'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export default function DateFilter({ currentDate }: { currentDate: string }) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()

  function handleChange(e: React.ChangeEvent<HTMLInputElement>) {
    const params = new URLSearchParams(searchParams.toString())
    if (e.target.value) {
      params.set('date', e.target.value)
    } else {
      params.delete('date')
    }
    router.push(`${pathname}?${params.toString()}`)
  }

  function handleClear() {
    const params = new URLSearchParams(searchParams.toString())
    params.delete('date')
    router.push(`${pathname}?${params.toString()}`)
  }

  return (
    <div className="flex items-center gap-1.5">
      <input
        type="date"
        value={currentDate}
        onChange={handleChange}
        className={`border border-gray-300 text-base md:text-sm px-3 py-1.5 rounded-lg text-gray-700 focus:outline-none focus:ring-2 focus:ring-blue-400 focus:border-transparent bg-white ${TAP_ALWAYS}`}
      />
      {currentDate && (
        <button
          onClick={handleClear}
          className={`text-xs text-gray-400 hover:text-gray-600 px-1.5 py-1 inline-flex items-center ${TAP_ALWAYS}`}
          title="Clear date filter"
        >
          Clear
        </button>
      )}
    </div>
  )
}
