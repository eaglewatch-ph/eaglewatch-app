// components/dashboard/anomalies/AnomaliesCard.tsx
// Server Component — no 'use client'.
// Renders 8 "warning lights" for the admin dashboard: one row per anomaly rule,
// colored by severity, each linking to its drill-down page.

import Link from 'next/link'
import { CardShell } from '@/components/dashboard/CardShell'
import { getAnomalies } from '@/lib/dashboard/anomalies/load'
import { getAdminAccess, canEditDiscipline } from '@/lib/admin-rbac/access'
import type { AnomalyResult } from '@/lib/dashboard/anomalies/types'
import type { Severity } from '@/lib/dashboard/anomalies/thresholds'
import { StalledNudgeButton } from './StalledNudgeButton'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

// Badge color by severity (active = count > 0)
const activeBadgeClasses: Record<Severity, string> = {
  danger: 'bg-red-100 text-red-700 ring-1 ring-red-200',
  warn: 'bg-amber-50 text-amber-700 ring-1 ring-amber-200',
  ok: 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200',
}

// Label color when active (count > 0)
const activeLabelClasses: Record<Severity, string> = {
  danger: 'text-gray-900 font-medium',
  warn: 'text-gray-900 font-medium',
  ok: 'text-gray-700',
}

// Dot indicator shown in row
const dotClasses: Record<Severity, string> = {
  danger: 'bg-red-500',
  warn: 'bg-amber-400',
  ok: 'bg-emerald-400',
}

function AnomalyRow({ result, canNudge }: { result: AnomalyResult; canNudge: boolean }) {
  const isUnavailable = result.unavailable === true
  const isActive = !isUnavailable && result.count > 0
  // Partial: the rule could not check some subjects. Real items still show, but a 0 is never a green clear.
  const isPartial = !isUnavailable && result.partial === true

  // Accessible label: "Guard Requests Overdue: 3 warning" / "Guard Requests Overdue: clear" / "unavailable"
  const stateLabel = isUnavailable
    ? 'unavailable'
    : isActive
      ? `${result.count} ${result.severity}${isPartial ? ' (partial, some could not be checked)' : ''}`
      : isPartial
        ? 'partial, some could not be checked'
        : 'clear'
  const ariaLabel = `${result.label}: ${stateLabel}`

  const rowContent = (
    <div
      className={`flex items-center justify-between gap-3 px-2 py-1.5 rounded transition-colors ${
        isActive ? 'hover:bg-gray-50' : 'hover:bg-gray-50/60'
      }`}
    >
      {/* Left: dot + label */}
      <div className="flex items-center gap-2 min-w-0">
        {isUnavailable ? (
          <span className="h-2 w-2 rounded-full bg-gray-300 shrink-0" aria-hidden="true" />
        ) : isActive ? (
          <span
            className={`h-2 w-2 rounded-full shrink-0 ${dotClasses[result.severity]}`}
            aria-hidden="true"
          />
        ) : isPartial ? (
          <span className="h-2 w-2 rounded-full bg-gray-300 shrink-0" aria-hidden="true" />
        ) : (
          // ok + count === 0: subtle check-like calm green dot
          <span
            className="h-2 w-2 rounded-full shrink-0 bg-emerald-300"
            aria-hidden="true"
          />
        )}
        <div className="min-w-0">
          <span
            className={`block text-xs truncate ${
              isUnavailable
                ? 'text-gray-400'
                : isActive
                  ? activeLabelClasses[result.severity]
                  : 'text-gray-500'
            }`}
          >
            {result.label}
          </span>
          {result.subtitle && (
            <span className={`block text-[11px] ${result.subtitleTone === 'info' ? 'text-gray-500' : 'text-red-600'}`}>{result.subtitle}</span>
          )}
        </div>
      </div>

      {/* Right: badge */}
      {isUnavailable ? (
        <span className="shrink-0 text-[10px] font-medium text-gray-400 tabular-nums">
          —
        </span>
      ) : isActive ? (
        <span className="shrink-0 flex items-center gap-1">
          {isPartial && <span className="text-[10px] font-medium text-amber-700">partial</span>}
          <span
            className={`min-w-[1.5rem] text-center text-xs font-semibold tabular-nums rounded-full px-1.5 py-0.5 ${activeBadgeClasses[result.severity]}`}
          >
            {result.count}
          </span>
        </span>
      ) : isPartial ? (
        <span className="shrink-0 text-[10px] font-medium text-amber-700">partial</span>
      ) : (
        // All-clear: calm muted green chip
        <span className="shrink-0 text-[10px] font-medium text-emerald-600 tabular-nums">
          ✓
        </span>
      )}
    </div>
  )

  // nudgeAllStalledCases needs Discipline EDIT (requireDisciplineEditor), so a view-only admin gets no button.
  const showNudge = canNudge && result.key === 'stalled-discipline' && !isUnavailable && result.count > 0
  return (
    <li className={showNudge ? 'flex items-center gap-2 pr-2' : undefined}>
      {/* `block` in both branches, never `inline-flex`: `rowContent` is a
          stacked block, and a flex box would lay its children out in a row.
          With the nudge button present this anchor is a flex child, where
          `block` is what the browser computes anyway. */}
      <Link
        href={result.drillHref}
        aria-label={ariaLabel}
        className={cn('block', TAP_MD, showNudge && 'flex-1 min-w-0')}
      >
        {rowContent}
      </Link>
      {showNudge && <StalledNudgeButton count={result.count} />}
    </li>
  )
}

export async function AnomaliesCard() {
  const [{ results, asOfMs }, access] = await Promise.all([getAnomalies(), getAdminAccess()])
  const canNudge = canEditDiscipline(access)

  // Count active alerts for the hero number + card-level severity
  const dangerCount = results.filter((r) => !r.unavailable && r.severity === 'danger' && r.count > 0).length
  const warnCount = results.filter((r) => !r.unavailable && r.severity === 'warn' && r.count > 0).length
  const activeCount = dangerCount + warnCount

  const cardSeverity = dangerCount > 0 ? 'danger' : warnCount > 0 ? 'warn' : 'ok'

  return (
    <CardShell
      cardKey="anomalies"
      title="Anomalies"
      subtitle="Operational warning lights"
      heroNum={activeCount > 0 ? activeCount : undefined}
      severity={cardSeverity}
      asOfMs={asOfMs}
    >
      <ul className="divide-y divide-gray-100">
        {results.map((result) => (
          <AnomalyRow key={result.key} result={result} canNudge={canNudge} />
        ))}
      </ul>
    </CardShell>
  )
}
