// components/dashboard/cards/RtbHotspotsCard.tsx
// Server Component — no 'use client' needed.
import Link from 'next/link'
import { CardShell } from '../CardShell'
import { getRtbHotspotsData } from '@/lib/dashboard/actions/rtb-hotspots'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export async function RtbHotspotsCard() {
  const { rows, asOfMs } = await getRtbHotspotsData()

  const heroNum = rows.reduce((sum, r) => sum + r.rtb, 0)
  const severity: 'ok' | 'warn' | 'danger' =
    heroNum >= 10 ? 'danger' : heroNum >= 3 ? 'warn' : 'ok'

  // Note: access denial is handled upstream by the visibility-resolver in
  // AdminDashboard.tsx (cards with classifications=['deployment','discipline']
  // are hidden unless the admin holds at least one). getRtbHotspotsData()
  // additionally guards via getAdminAccess() + canViewSection as a
  // belt-and-suspenders server-action check (returns rows=[] on denial).

  return (
    <CardShell
      cardKey="rtb-hotspots"
      title="RTB hotspots"
      subtitle="Sites with most guards return-to-base for discipline · ≥10 = red"
      heroNum={heroNum}
      severity={severity}
      spanCols={4}
      asOfMs={asOfMs}
      viewAllHref="/dashboard/admin/clients/detachments?view=map&lens=workforce"
      viewAllLabel="Open workforce map →"
    >
      {rows.length === 0 ? (
        <p className="text-sm text-gray-400 py-2">No sites with RTB guards.</p>
      ) : (
        <ul className="divide-y divide-gray-100">
          {rows.map((row) => {
            const href = `/dashboard/admin/clients/detachments?view=map&lens=workforce&focus=${row.detachmentId}`
            const location = [row.city, row.area].filter(Boolean).join(' · ')
            return (
              <li key={row.detachmentId}>
                {/* `block`, not `inline-flex`: the row inside is a stacked
                    block and a flex box would put its halves side by side. */}
                <Link
                  href={href}
                  aria-label={`${row.name} — ${row.rtb} RTB guards`}
                  className={cn('block', TAP_MD)}
                >
                  <div className="flex items-baseline justify-between gap-3 px-1.5 py-1.5 rounded hover:bg-gray-50 transition-colors">
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-medium text-gray-900 truncate">{row.name}</p>
                      {location && (
                        <p className="text-[10px] text-gray-500 truncate mt-0.5">{location}</p>
                      )}
                    </div>
                    <span className="text-sm font-semibold tabular-nums shrink-0 text-red-600">
                      {row.rtb}
                    </span>
                  </div>
                </Link>
              </li>
            )
          })}
        </ul>
      )}
    </CardShell>
  )
}
