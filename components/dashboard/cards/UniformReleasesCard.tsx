// components/dashboard/cards/UniformReleasesCard.tsx
// Uniform Releases detail card — RSC wrapper (§5).
// Registered in the 'materials' section; classification 'materials'.
// Does NOT touch the existing UniformReleasesPendingCard
// (which reads employees.latest_uniform_release — keep it separate).

import Link from 'next/link'
import { CardShell } from '../CardShell'
import { getHealthCard } from '@/lib/dashboard/health/load'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

/** Format PHP value with commas, no decimals for large values */
function fmtPHP(value: number): string {
  if (value === 0) return '₱0'
  if (value >= 1000) {
    return `₱${Math.round(value).toLocaleString('en-PH')}`
  }
  return `₱${value.toFixed(2)}`
}

export async function UniformReleasesCard() {
  const uniforms = await getHealthCard('uniforms')

  if (!uniforms || uniforms.unavailable) {
    return (
      <CardShell
        cardKey="uniform-releases-detail"
        title="Uniform Releases"
        subtitle="Issued last 90d · outstanding · overdue"
        heroNum="—"
        severity="ok"
        spanCols={2}
        asOfMs={uniforms?.asOfMs ?? Date.now()}
      >
        <p className="text-xs text-gray-400 mt-2">Unavailable — data could not be loaded.</p>
      </CardShell>
    )
  }

  const overdueCount = uniforms.overdueTotal

  return (
    <CardShell
      cardKey="uniform-releases-detail"
      title="Uniform Releases"
      subtitle={`Issued last 90d · outstanding · overdue`}
      heroNum={uniforms.outstanding}
      severity={overdueCount > 0 ? 'warn' : 'ok'}
      spanCols={2}
      asOfMs={uniforms.asOfMs}
    >
      {/* Stats strip */}
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-600 mt-1 mb-3">
        <div>
          <span className="font-semibold text-gray-900">{uniforms.issuedLast90d}</span>
          {' '}issued (90d)
        </div>
        <div>
          <span className="font-semibold text-gray-900">{uniforms.outstanding}</span>
          {' '}outstanding
        </div>
        <div>
          <span className="font-semibold text-gray-900">{fmtPHP(uniforms.outstandingValue)}</span>
          {' '}value at risk
        </div>
      </div>

      {/* Recent items list */}
      {uniforms.recentItems.length === 0 ? (
        <p className="text-xs text-gray-400">No recent releases.</p>
      ) : (
        <ul className="divide-y divide-gray-100 text-xs">
          {uniforms.recentItems.map(item => (
            <li key={item.id} className="py-1.5 flex items-center justify-between gap-2">
              <Link
                href={item.profileHref}
                className={cn('inline-flex items-center md:inline text-blue-700 hover:underline truncate flex-1', TAP_MD)}
              >
                {item.item_name}
                {item.item_category ? ` (${item.item_category})` : ''}
              </Link>
              <div className="flex items-center gap-1.5 shrink-0">
                {item.isOverdue && (
                  <span className="rounded-full bg-amber-50 px-1.5 py-0.5 text-amber-700 ring-1 ring-amber-200 font-medium">
                    overdue
                  </span>
                )}
                {!item.returned_at && (
                  <span className="text-gray-400">outstanding</span>
                )}
                {item.returned_at && (
                  <span className="text-emerald-600">returned</span>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </CardShell>
  )
}
