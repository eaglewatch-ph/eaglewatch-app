import Link from 'next/link'
import { ChevronRight, FileClock, ClipboardCheck, UserX, TrendingDown, MapPin } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { HomeCard, HomeCardKey, HomeCardSeverity } from '@/lib/supervisors-portal/home-cards'

const ICONS: Record<HomeCardKey, typeof FileClock> = {
  requests: FileClock,
  dar: ClipboardCheck,
  awol: UserX,
  deviation: TrendingDown,
  addresses: MapPin,
}

const SEVERITY: Record<HomeCardSeverity, { ring: string; chip: string; value: string }> = {
  ok:     { ring: 'border-gray-200',   chip: 'bg-gray-100 text-gray-600',     value: 'text-gray-900' },
  info:   { ring: 'border-gray-200',   chip: 'bg-gray-100 text-gray-600',     value: 'text-gray-500' },
  warn:   { ring: 'border-amber-200',  chip: 'bg-amber-100 text-amber-700',   value: 'text-amber-700' },
  danger: { ring: 'border-rose-200',   chip: 'bg-rose-100 text-rose-700',     value: 'text-rose-700' },
}

export default function HomeSummaryCard({ card }: { card: HomeCard }) {
  const Icon = ICONS[card.key]
  const s = SEVERITY[card.severity]
  return (
    <Link
      href={card.href}
      className={cn(
        'flex items-center gap-3 rounded-xl border bg-white p-4 min-h-[44px] shadow-sm transition-colors hover:bg-gray-50 active:bg-gray-100',
        s.ring,
      )}
    >
      <span className={cn('flex h-10 w-10 shrink-0 items-center justify-center rounded-lg', s.chip)}>
        <Icon className="h-5 w-5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-xs font-medium uppercase tracking-wide text-gray-500">{card.label}</span>
        <span className={cn('block text-2xl font-bold leading-tight', s.value)}>{card.value}</span>
        <span className="block truncate text-xs text-gray-500">{card.sub}</span>
      </span>
      <ChevronRight className="h-5 w-5 shrink-0 text-gray-300" aria-hidden />
    </Link>
  )
}
