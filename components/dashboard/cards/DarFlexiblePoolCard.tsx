// components/dashboard/cards/DarFlexiblePoolCard.tsx
// §3.8 — today's actionable flexible-pool view: who's covering what
// (dar_supervisor_coverage via the canonical isCovering gate) + how many
// enrolled detachments have a pool-vs-IDOF mismatch (structural — posts vs
// IDOF, not draft-dependent).

import Link from 'next/link'
import { getHealthCard } from '@/lib/dashboard/health/load'
import { CardShell } from '@/components/dashboard/CardShell'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

export async function DarFlexiblePoolCard() {
  const darPool = await getHealthCard('darPool')

  if (!darPool || darPool.unavailable) {
    return (
      <CardShell
        cardKey="dar-flexible-pool"
        title="DAR Flexible Pool"
        subtitle="Supervisor coverage · pool vs IDOF"
        heroNum="—"
        severity="ok"
        spanCols={2}
        asOfMs={darPool?.asOfMs ?? Date.now()}
      >
        <p className="text-xs text-gray-400 mt-2">Unavailable — data could not be loaded.</p>
      </CardShell>
    )
  }

  const severity = darPool.mismatchCount >= 5 ? 'danger' : darPool.mismatchCount > 0 ? 'warn' : 'ok'
  const extraCoverage = darPool.coverageTotal - darPool.coverageItems.length

  return (
    <CardShell
      cardKey="dar-flexible-pool"
      title="DAR Flexible Pool"
      subtitle={`${plural(darPool.supervisorsCovering, 'supervisor')} covering ${plural(darPool.detachmentsCovered, 'detachment')} today`}
      heroNum={darPool.supervisorsCovering}
      severity={severity}
      spanCols={2}
      asOfMs={darPool.asOfMs}
      viewAllHref="/dashboard/admin/manhour/dar"
      viewAllLabel="DAR dashboard →"
    >
      {darPool.coverageItems.length === 0 ? (
        <p className="text-xs text-gray-400 mt-2">No active coverage windows today.</p>
      ) : (
        <ul className="mt-2 divide-y divide-gray-100">
          {darPool.coverageItems.map(c => (
            <li key={c.id} className="flex items-center justify-between gap-2 py-1.5">
              <span className="min-w-0">
                <span className="block truncate text-sm text-gray-800">{c.supervisorName}</span>
                <span className="block truncate text-[11px] text-gray-400">{c.detachmentName}</span>
              </span>
              <span className="shrink-0 text-[11px] text-gray-400 tabular-nums">until {c.until}</span>
            </li>
          ))}
        </ul>
      )}
      {extraCoverage > 0 && (
        <p className="text-[11px] text-gray-400 mt-1">+{extraCoverage} more coverage window{extraCoverage === 1 ? '' : 's'}</p>
      )}
      <Link
        href="/dashboard/admin/manhour/dar"
        className={cn('mt-2 flex items-center justify-between gap-2 border-t border-gray-100 pt-2 hover:underline', TAP_MD)}
      >
        <span className="text-sm text-gray-800">Pool–IDOF mismatches</span>
        <span className={`tabular-nums text-sm font-semibold ${darPool.mismatchCount > 0 ? 'text-amber-600' : 'text-gray-700'}`}>
          {darPool.mismatchCount}/{darPool.enrolledCount}
        </span>
      </Link>
    </CardShell>
  )
}
