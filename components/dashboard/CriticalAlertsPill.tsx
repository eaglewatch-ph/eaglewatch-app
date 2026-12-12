// components/dashboard/CriticalAlertsPill.tsx
// Three-signal system-health pill. Click opens a popover listing each
// signal with its current count and a deep link to act on it.
'use client'
import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import type { CriticalAlertsSummary } from '@/lib/dashboard/actions/critical-alerts'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const stateClass = {
  green:  'bg-green-50  border-green-200  text-green-800',
  amber:  'bg-amber-50  border-amber-300  text-amber-800  hover:bg-amber-100',
  red:    'bg-red-50    border-red-300    text-red-800    font-semibold hover:bg-red-100',
} as const
const stateDot = {
  green: 'text-green-600 font-bold',
  amber: 'text-amber-600 font-bold',
  red:   'text-red-700   font-bold',
} as const

export function CriticalAlertsPill({ summary }: { summary: CriticalAlertsSummary }) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement | null>(null)

  // Outside-click and Escape close.
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current) return
      if (!wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const isClear = summary.state === 'green'

  // Build the inline summary line — only mention signals with a non-zero
  // count to keep the chip readable. Clear state preserves the original
  // descriptive line.
  const inlineLine = isClear
    ? 'No incidents >24h · no cron failures <6h · no blocked actions <24h'
    : summary.signals
        .filter(s => s.count > 0)
        .map(s => `${s.count} ${s.label.toLowerCase()}`)
        .join(' · ')

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        onClick={() => !isClear && setOpen(o => !o)}
        disabled={isClear}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={
          isClear
            ? 'Critical alerts — all clear'
            : `Critical alerts — ${summary.totalCount} signal${summary.totalCount === 1 ? '' : 's'} need attention. Click to see the breakdown.`
        }
        className={`w-full flex items-center justify-between px-3.5 py-2 rounded-lg text-xs border transition-colors ${TAP_MD} ${
          stateClass[summary.state]
        } ${isClear ? 'cursor-default' : 'cursor-pointer'} ${open ? 'ring-2 ring-offset-1 ring-amber-300' : ''}`}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span aria-hidden="true" className={stateDot[summary.state]}>
            {isClear ? '✓' : '!'}
          </span>
          <span className="font-semibold">
            {isClear ? 'Critical Alerts — Clear' : `Critical Alerts — ${summary.totalCount}`}
          </span>
        </div>
        <span className="text-[11px] opacity-80 ml-2 truncate">
          {inlineLine}
          {!isClear && (
            <span aria-hidden="true" className="ml-2">{open ? '▾' : '▸'}</span>
          )}
        </span>
      </button>

      {open && !isClear && (
        <div
          role="dialog"
          aria-label="Critical alerts breakdown"
          className="absolute left-0 right-0 top-full mt-2 z-30 bg-white border border-gray-200 rounded-lg shadow-lg overflow-hidden"
        >
          <div className="px-4 py-3 border-b border-gray-100">
            <h4 className="text-sm font-semibold text-gray-900">Critical alerts breakdown</h4>
            <p className="text-[11px] text-gray-500 mt-0.5">
              Three system-health signals that should always be zero.
            </p>
          </div>
          <ul className="divide-y divide-gray-100">
            {summary.signals.map(s => {
              const isZero = s.count === 0
              const countClass = isZero
                ? 'bg-green-100 text-green-700'
                : s.key === 'blocked-actions'
                  ? 'bg-amber-100 text-amber-800'
                  : 'bg-red-100 text-red-700'
              return (
                <li key={s.key}>
                  <Link
                    href={s.href}
                    className={cn('flex items-start gap-3 px-4 py-2.5 hover:bg-gray-50 transition-colors', TAP_MD)}
                  >
                    <span
                      className={`shrink-0 text-xs font-semibold tabular-nums px-2 py-0.5 rounded ${countClass}`}
                    >
                      {s.count}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-medium text-gray-900">{s.label}</p>
                      <p className="text-[10px] text-gray-500 mt-0.5">{s.hint}</p>
                    </div>
                    <span aria-hidden="true" className="text-blue-500 text-xs shrink-0">
                      →
                    </span>
                  </Link>
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </div>
  )
}
