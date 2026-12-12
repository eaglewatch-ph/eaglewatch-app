// app/dashboard/admin/website-leads/analytics/WindowSelector.tsx
'use client'
import { useRouter, useSearchParams } from 'next/navigation'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const OPTS: Array<{ v: string; label: string }> = [
  { v: '30', label: '30d' }, { v: '90', label: '90d' }, { v: '365', label: '1y' }, { v: 'all', label: 'All-time' },
]

export function WindowSelector() {
  const router = useRouter()
  const sp = useSearchParams()
  const current = sp.get('window') ?? 'all'
  return (
    <div className="inline-flex rounded-lg border border-gray-200 overflow-hidden text-xs">
      {OPTS.map((o) => (
        <button
          key={o.v}
          onClick={() => router.push(`?window=${o.v}`, { scroll: false })}
          className={cn(TAP_MD, 'px-3 py-1.5 border-l first:border-l-0 border-gray-200', current === o.v ? 'bg-slate-900 text-white font-semibold' : 'bg-white text-gray-700')}
        >{o.label}</button>
      ))}
    </div>
  )
}
