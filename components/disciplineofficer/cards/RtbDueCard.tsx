import Link from 'next/link'
import { CardShell } from '@/components/dashboard/CardShell'
import { getRtbDue } from '@/lib/dashboard/role-home/fetchers/discipline-officer/rtb-due'
import { disciplineCaseHref } from '@/lib/dashboard/role-home/fetchers/discipline-officer/deep-links'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function RtbDueCard({ ctx: _ctx }: { ctx: RoleHomeContext }) {
  const { count, rows } = await getRtbDue(7)

  return (
    <CardShell
      cardKey="do-rtb-due"
      title="Returning from suspension"
      subtitle="returning within 7 days"
      heroNum={count}
      severity={count > 0 ? 'warn' : 'ok'}
      viewAllHref="/dashboard/admin/discipline-cases?tab=rbtd"
    >
      {rows.length === 0 ? (
        <p className="text-sm text-gray-400 py-1">No suspensions returning soon.</p>
      ) : (
        <ul className="space-y-1 mt-1">
          {rows.map((r) => (
            // r.id is the ias_records.id (getRtbDue selects from ias_records); resolveSeedCase
            // opens it via its deviation-id / rbtd-iasRecordId match paths.
            <li key={r.id} className="text-sm">
              <Link href={disciplineCaseHref(r.id)} className="block rounded -mx-1 px-1 hover:bg-gray-50">
                <span className="font-medium text-gray-800">{r.guardName}</span>
                <span className="text-gray-500 ml-1">· {r.rtbDate.slice(0, 10)}</span>
                {r.blotter && (
                  <span className="text-gray-400 ml-1 text-xs">({r.blotter})</span>
                )}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </CardShell>
  )
}
