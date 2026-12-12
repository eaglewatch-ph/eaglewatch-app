'use client'

import { useState } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export default function MetadataCell({ value }: { value: unknown }) {
  const [open, setOpen] = useState(false)
  if (value == null || (typeof value === 'object' && Object.keys(value as object).length === 0)) {
    return <span className="text-xs text-gray-300">—</span>
  }
  const json = JSON.stringify(value)
  const truncated = json.length > 60 ? json.slice(0, 60) + '…' : json
  return (
    <button
      type="button"
      onClick={() => setOpen((v) => !v)}
      className={cn(TAP_MD, 'text-left text-xs text-gray-700 hover:text-gray-900 max-w-[280px]')}
      title={open ? 'Click to collapse' : 'Click to expand'}
    >
      {open ? (
        <pre className="whitespace-pre-wrap break-words font-mono bg-gray-50 border border-gray-200 rounded p-2 text-[11px]">
          {JSON.stringify(value, null, 2)}
        </pre>
      ) : (
        <span className="font-mono line-clamp-1">{truncated}</span>
      )}
    </button>
  )
}
