import Link from 'next/link'
import { CardShell } from '@/components/dashboard/CardShell'
import { disciplineFiledByHref } from '@/lib/dashboard/role-home/fetchers/discipline-officer/deep-links'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function TopSupervisorsCard({ ctx }: { ctx: RoleHomeContext }) {
  const topSupervisors = ctx.do?.topSupervisors ?? []

  return (
    <CardShell
      cardKey="do-top-supervisors"
      title="Top filers"
      subtitle={topSupervisors.length > 0 ? 'supervisors by cases filed' : 'no cases in window'}
      heroNum={topSupervisors.length}
      severity="ok"
      viewAllHref="/dashboard/admin/discipline-cases"
    >
      {topSupervisors.length === 0 ? (
        <p className="text-sm text-gray-400 py-1">No supervisors filed cases in this window.</p>
      ) : (
        <ol className="space-y-1 mt-1">
          {topSupervisors.map((entry, i) => (
            <li key={entry.id} className="text-sm flex justify-between gap-2">
              {/* entry.id is a profiles.id UUID (filer); always set since TopListEntry.id is string
                  (not nullable), but guard defensively so a missing-id row doesn't produce a dead link. */}
              {entry.id ? (
                <Link href={disciplineFiledByHref(entry.id)} className="block rounded -mx-1 px-1 hover:bg-gray-50 flex-1 flex items-center gap-2 min-w-0">
                  <span className="text-gray-500 tabular-nums shrink-0">{i + 1}.</span>
                  <span className="font-medium text-gray-800 flex-1 min-w-0 truncate">{entry.name}</span>
                  <span className="text-gray-500 tabular-nums shrink-0">{entry.count}</span>
                </Link>
              ) : (
                <>
                  <span className="text-gray-500 tabular-nums shrink-0">{i + 1}.</span>
                  <span className="font-medium text-gray-800 flex-1 min-w-0 truncate">{entry.name}</span>
                  <span className="text-gray-500 tabular-nums shrink-0">{entry.count}</span>
                </>
              )}
            </li>
          ))}
        </ol>
      )}
    </CardShell>
  )
}
