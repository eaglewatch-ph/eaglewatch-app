import Link from 'next/link'
import { CardShell } from '@/components/dashboard/CardShell'
import { tallyBySource } from '@/lib/dashboard/role-home/fetchers/discipline-officer/by-source'
import { disciplineSourceHref } from '@/lib/dashboard/role-home/fetchers/discipline-officer/deep-links'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

const SOURCE_LABELS: Record<string, string> = {
  biometric: 'Biometric',
  single_post: 'Single-post recon',
  arrival: 'Arrival sound-off',
  deviation_queue: 'Deviation queue',
  manual: 'Manual / other',
}

function sourceLabel(source: string): string {
  return SOURCE_LABELS[source] ?? source
}

export default async function BySourceCard({ ctx }: { ctx: RoleHomeContext }) {
  const tally = tallyBySource(ctx.do?.deviationRows ?? [])
  const total = tally.reduce((s, t) => s + t.count, 0)

  return (
    <CardShell
      cardKey="do-by-source"
      title="Cases by source"
      subtitle={total > 0 ? `${total} deviation case${total !== 1 ? 's' : ''} in window` : 'no deviation cases'}
      heroNum={total}
      severity="ok"
      viewAllHref="/dashboard/admin/discipline-cases"
    >
      {tally.length === 0 ? (
        <p className="text-sm text-gray-400 py-1">No deviation cases in this window.</p>
      ) : (
        <ul className="space-y-1 mt-1">
          {tally.map((t) => (
            <li key={t.source} className="text-sm">
              <Link href={disciplineSourceHref(t.source)} className="rounded -mx-1 px-1 hover:bg-gray-50 flex items-center justify-between gap-2">
                <span className="text-gray-700">{sourceLabel(t.source)}</span>
                <span className="text-gray-500 tabular-nums shrink-0">{t.count}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </CardShell>
  )
}
