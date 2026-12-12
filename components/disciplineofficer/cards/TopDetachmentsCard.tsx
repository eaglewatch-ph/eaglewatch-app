import Link from 'next/link'
import { CardShell } from '@/components/dashboard/CardShell'
import { aggregateTopList } from '@/app/dashboard/admin/discipline-cases/lib/analytics'
import { disciplineDetachmentHref } from '@/lib/dashboard/role-home/fetchers/discipline-officer/deep-links'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function TopDetachmentsCard({ ctx }: { ctx: RoleHomeContext }) {
  const deviationRows = ctx.do?.deviationRows ?? []
  const rbtdRows = ctx.do?.rbtdRows ?? []

  const combined = [
    ...deviationRows.map((r) => ({ id: r.detachmentId, name: r.detachmentName ?? '—' })),
    ...rbtdRows.map((r) => ({ id: r.detachmentId, name: r.detachmentName ?? '—' })),
  ]

  const top = aggregateTopList(combined, 5)

  return (
    <CardShell
      cardKey="do-top-detachments"
      title="Discipline hotspots"
      subtitle={top.length > 0 ? `Top ${top.length} detachment${top.length !== 1 ? 's' : ''} by case count` : 'no cases in window'}
      heroNum={top.length}
      severity="ok"
      viewAllHref="/dashboard/admin/discipline-cases"
    >
      {top.length === 0 ? (
        <p className="text-sm text-gray-400 py-1">No cases in this window.</p>
      ) : (
        <ol className="space-y-1 mt-1">
          {top.map((entry, i) => (
            <li key={entry.id} className="text-sm flex justify-between gap-2">
              {/* entry.id is a detachmentId, but the source r.detachmentId is nullable;
                  guard so a null-id rollup row renders plain text instead of a dead link. */}
              {entry.id ? (
                <Link href={disciplineDetachmentHref(entry.id)} className="block rounded -mx-1 px-1 hover:bg-gray-50 flex-1 flex items-center gap-2 min-w-0">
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
