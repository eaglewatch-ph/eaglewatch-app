import Link from 'next/link'
import { CardShell } from '@/components/dashboard/CardShell'
import { getRecentlyVoided } from '@/lib/dashboard/role-home/fetchers/discipline-officer/recently-voided'
import { disciplineCaseHref } from '@/lib/dashboard/role-home/fetchers/discipline-officer/deep-links'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function RecentlyVoidedCard({ ctx: _ctx }: { ctx: RoleHomeContext }) {
  const { count, rows } = await getRecentlyVoided(14)

  return (
    <CardShell
      cardKey="do-recently-voided"
      title="Recently voided"
      subtitle="voided in last 14 days"
      heroNum={count}
      severity="ok"
      viewAllHref="/dashboard/admin/discipline-cases?tab=deviation&status=voided"
    >
      {rows.length === 0 ? (
        <p className="text-sm text-gray-400 py-1">No recent voids.</p>
      ) : (
        <ul className="space-y-1 mt-1">
          {rows.map((r) => (
            <li key={r.id} className="text-sm">
              <Link href={disciplineCaseHref(r.id)} className="block rounded -mx-1 px-1 hover:bg-gray-50">
                <span className="font-medium text-gray-800">{r.blotter ?? '—'}</span>
                <span className="text-gray-500 ml-1">· {r.reason ?? '—'}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </CardShell>
  )
}
