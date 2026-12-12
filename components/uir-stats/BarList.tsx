'use client'
// components/uir-stats/BarList.tsx — CSS bar list (no library). Used by the area/city,
// region/PC, day-of-week and evidence cards. A row with onClick is a real button
// (TAP_MD); a row without one is static text.
import type { ReactNode } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type BarListRow = {
  key: string
  label: ReactNode
  value: number
  /** Optional second segment drawn over the bar's start (e.g. rejected share), in the same units as value. */
  tail?: number
  sub?: string
  color?: string
  tailColor?: string
  bold?: boolean
  indent?: boolean
  muted?: boolean
  onClick?: () => void
}

type Props = {
  rows: BarListRow[]
  /** Denominator for bar widths; defaults to the largest value. */
  max?: number
  fmt?: (v: number) => string
  className?: string
}

export function BarList({ rows, max, fmt = (v) => v.toLocaleString('en-PH'), className }: Props) {
  const m = max ?? Math.max(1, ...rows.map((r) => r.value))
  return (
    <div className={cn('grid gap-1', className)}>
      {rows.map((r) => {
        const inner = (
          <>
            <span className={cn('truncate text-[13px]', r.bold && 'font-semibold', r.muted && 'text-gray-500', r.indent && 'pl-3 text-gray-700')}>{r.label}</span>
            <span className="relative h-[10px] overflow-hidden rounded bg-gray-100" aria-hidden="true">
              <i data-testid={`bar-${r.key}`} className="absolute inset-y-0 left-0 block rounded" style={{ width: `${Math.min(100, (r.value / m) * 100)}%`, background: r.color ?? (r.muted ? '#9ca3af' : '#2563eb') }} />
              {r.tail ? <i data-testid={`tail-${r.key}`} className="absolute inset-y-0 left-0 block rounded" style={{ width: `${Math.min(100, (r.tail / m) * 100)}%`, background: r.tailColor ?? '#be123c' }} /> : null}
            </span>
            <span className={cn('text-right text-[13px] font-semibold tabular-nums', r.muted && 'text-gray-500')}>
              {fmt(r.value)}{r.sub && <small className="ml-1 font-medium text-gray-500">{r.sub}</small>}
            </span>
          </>
        )
        const cls = 'grid grid-cols-[minmax(0,140px)_1fr_auto] items-center gap-2 md:grid-cols-[minmax(0,180px)_1fr_auto]'
        return r.onClick
          ? <button key={r.key} type="button" onClick={r.onClick} className={cn(TAP_MD, cls, 'w-full rounded px-1 text-left hover:bg-gray-50')}>{inner}</button>
          : <div key={r.key} className={cn(cls, 'px-1 py-0.5')}>{inner}</div>
      })}
    </div>
  )
}
