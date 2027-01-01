// components/reports/StatTile.tsx
// Shared KPI stat tile for the McDonald's Stores surfaces (dashboard card +
// Stores shift-count tab). Pure presentational — no client hooks — so it renders
// on both sides of the RSC boundary (server dashboard card AND client Stores tab).
import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import { Card, CardContent } from '@/components/ui/card'
import { TrendSparkline } from '@/components/dashboard/TrendSparkline'

export type StatTone = 'default' | 'red' | 'amber' | 'green' | 'blue'

const ICON_TONE: Record<StatTone, string> = {
  default: 'text-gray-500 bg-gray-100',
  red: 'text-red-600 bg-red-50',
  amber: 'text-amber-600 bg-amber-50',
  green: 'text-green-600 bg-green-50',
  blue: 'text-blue-600 bg-blue-50',
}
const VALUE_TONE: Record<StatTone, string> = {
  default: 'text-gray-900',
  red: 'text-red-700',
  amber: 'text-amber-700',
  green: 'text-green-700',
  blue: 'text-blue-700',
}
const SPARK_TONE: Record<StatTone, string> = {
  default: 'text-gray-400',
  red: 'text-red-500',
  amber: 'text-amber-500',
  green: 'text-green-600',
  blue: 'text-blue-500',
}

export function StatTile({
  icon: Icon,
  label,
  value,
  sub,
  tone = 'default',
  compact = false,
  spark,
  note,
  footer,
}: {
  icon: LucideIcon
  label: string
  value: string | number
  sub?: string
  tone?: StatTone
  compact?: boolean
  /** Optional trend points (oldest→newest). Hidden until ≥3 non-null points accrue. */
  spark?: Array<number | null>
  /** Range delta line, e.g. "+5 since Sep 5" — only for tiles mapped to a same-unit snapshot series. */
  note?: string
  /** A link or action under the figures. */
  footer?: ReactNode
}) {
  const showSpark = !!spark && spark.filter((p) => p != null).length >= 3
  return (
    <Card className="gap-0 rounded-xl py-0 shadow-sm">
      <CardContent className={compact ? 'p-3' : 'p-3.5'}>
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className={`font-bold tabular-nums leading-none ${compact ? 'text-lg' : 'text-2xl'} ${VALUE_TONE[tone]}`}>
              {value}
            </p>
            <p className="mt-1.5 break-words text-xs font-medium text-gray-500">{label}</p>
            {sub && <p className="mt-0.5 truncate text-[11px] text-gray-400">{sub}</p>}
            {note && <p className="mt-0.5 truncate text-[11px] font-medium text-gray-500">{note}</p>}
          </div>
          <span className={`shrink-0 rounded-lg p-1.5 ${ICON_TONE[tone]}`} aria-hidden="true">
            <Icon className="size-4" />
          </span>
        </div>
        {footer}
        {showSpark && (
          <div className="mt-2">
            <TrendSparkline points={spark!} width={72} height={14} color={SPARK_TONE[tone]} />
          </div>
        )}
      </CardContent>
    </Card>
  )
}
