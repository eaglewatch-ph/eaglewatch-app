'use client'

import { useUrlParams } from '@/lib/use-url-params'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export default function DateFilter({ currentDate }: { currentDate: string }) {
  const { writeParams } = useUrlParams()

  function handleChange(e: React.ChangeEvent<HTMLInputElement>) {
    const value = e.target.value
    writeParams((params) => {
      if (value) {
        params.set('date', value)
      } else {
        params.delete('date')
      }
    }, { push: true })
  }

  function handleClear() {
    writeParams((params) => {
      params.delete('date')
    }, { push: true })
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <input
        type="date"
        value={currentDate}
        onChange={handleChange}
        className={`min-w-0 border border-gray-300 text-base px-3 py-1.5 rounded-lg text-gray-700 focus:outline-none focus:ring-2 focus:ring-blue-400 focus:border-transparent bg-white ${TAP_ALWAYS}`}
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
