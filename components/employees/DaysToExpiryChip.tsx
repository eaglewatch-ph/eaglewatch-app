// components/employees/DaysToExpiryChip.tsx
'use client'
import { daysBetween, expiryBucket } from '@/lib/employees/documents-pure'

const TONE: Record<string, string> = {
  expired:  'bg-red-100 text-red-800 ring-red-200',
  critical: 'bg-amber-100 text-amber-800 ring-amber-200',
  warning:  'bg-yellow-50 text-yellow-700 ring-yellow-200',
  ok:       'bg-emerald-50 text-emerald-700 ring-emerald-200',
}

export function DaysToExpiryChip({ expiry, today }: { expiry: string | null; today: string }) {
  const bucket = expiryBucket(expiry, today)
  if (!expiry || !bucket) return <span className="text-zinc-400">—</span>
  const d = daysBetween(today, expiry)
  const label = d < 0 ? `Expired ${Math.abs(d)}d ago` : d === 0 ? 'Expires today' : `${d}d left`
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ${TONE[bucket]}`}>
      {label}
    </span>
  )
}
