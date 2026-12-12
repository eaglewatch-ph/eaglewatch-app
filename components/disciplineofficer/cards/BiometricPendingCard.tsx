import Link from 'next/link'
import { CardShell } from '@/components/dashboard/CardShell'
import {
  getBiometricPendingCount,
  getBiometricPendingList,
} from '@/lib/dashboard/role-home/fetchers/discipline-officer/biometric-pending'
import { biometricViolationHref } from '@/lib/dashboard/role-home/fetchers/discipline-officer/deep-links'
import { TYPE_LABELS } from '@/lib/manhour/violation-labels'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'
import { DoBiometricPendingPill } from './DoBiometricPendingPill'

/** Format a YYYY-MM-DD date string compactly ("Feb 4"). Anchors to noon UTC so
 *  the calendar day is stable across server/client timezones (no hydration mismatch). */
function fmtWorkDate(ymd: string): string {
  const d = new Date(ymd + 'T12:00:00Z')
  return d.toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'UTC' })
}

export default async function BiometricPendingCard({ ctx: _ctx }: { ctx: RoleHomeContext }) {
  // Fetch count and top-5 list in parallel — no serial round-trip.
  const [n, list] = await Promise.all([
    getBiometricPendingCount(),
    getBiometricPendingList(5),
  ])

  return (
    <CardShell
      cardKey="do-biometric-pending"
      title="Biometric violations pending"
      subtitle="not yet escalated to IAS"
      heroNum={n}
      severity={n > 0 ? 'warn' : 'ok'}
      viewAllHref="/dashboard/admin/manhour/biometrics"
    >
      <DoBiometricPendingPill />
      {n === 0 ? (
        <p className="text-sm text-gray-400 py-1">All violations triaged.</p>
      ) : (
        <>
          <p className="text-sm text-gray-700 py-1">
            {n} biometric violation{n === 1 ? '' : 's'} pending escalation to IAS.
          </p>
          {list.length > 0 && (
            <ol className="space-y-1 mt-2">
              {list.map((row, i) => (
                <li key={row.id} className="text-sm">
                  <Link
                    href={biometricViolationHref(row.batchId, row.id)}
                    className="block rounded -mx-1 px-1 hover:bg-gray-50 flex items-center gap-2 min-w-0"
                  >
                    <span className="text-gray-500 tabular-nums shrink-0">{i + 1}.</span>
                    <span className="font-medium text-gray-800 flex-1 min-w-0 truncate">{row.guardName}</span>
                    <span className="text-gray-500 shrink-0 truncate max-w-[7rem]" title={TYPE_LABELS[row.violationType] ?? row.violationType}>
                      {TYPE_LABELS[row.violationType] ?? row.violationType}
                    </span>
                    <span className="text-gray-400 tabular-nums shrink-0 text-xs">{fmtWorkDate(row.workDate)}</span>
                  </Link>
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </CardShell>
  )
}
