import Link from 'next/link'
import { createAdminClient } from '@/lib/supabase/admin'
import { CardShell } from '@/components/dashboard/CardShell'
import { stalledDisciplineRule } from '@/lib/dashboard/anomalies/rules/stalled-discipline'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { disciplineCaseHref } from '@/lib/dashboard/role-home/fetchers/discipline-officer/deep-links'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function StalledCard({ ctx }: { ctx: RoleHomeContext }) {
  // Service-role read: behind requireDisciplineViewer, so a pure discipline_officer
  // (no 'admin' bit) still gets the stalled list + resolved guard/detachment names.
  const supabase = createAdminClient()
  const today = ctx.do?.today ?? getRequestTodayPHT()
  const res = await stalledDisciplineRule.compute({ supabase, today } as any)

  return (
    <CardShell
      cardKey="do-stalled"
      title="Stalled cases"
      subtitle="open >2 days, no action"
      heroNum={res.count}
      severity={res.count > 0 ? 'danger' : 'ok'}
      viewAllHref="/dashboard/admin/discipline-cases?tab=deviation&status=needs_action"
    >
      {res.count === 0 ? (
        <p className="text-sm text-gray-400 py-1">Nothing stalled.</p>
      ) : (
        <ul className="space-y-1 mt-1">
          {res.items.slice(0, 5).map((item) => (
            <li key={item.id} className="text-sm">
              <Link href={disciplineCaseHref(item.id)} className="block rounded -mx-1 px-1 hover:bg-gray-50">
                <span className="font-medium text-gray-800">{item.name}</span>
                {item.subText && (
                  <span className="text-gray-500 ml-1">· {item.subText}</span>
                )}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </CardShell>
  )
}
