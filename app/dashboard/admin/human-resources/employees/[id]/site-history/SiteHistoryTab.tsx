// Site History tab — server component. One line per change of the guard's site, newest first: when (PHT), from -> to, and how it happened.
// Data lives in employees_detachment_audit (trigger on employees.detachment_id), read under the caller's own RLS scope (see queries.ts).

import { ArrowRight } from 'lucide-react'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { EmptyState } from '@/components/ui/empty-state'
import { Panel } from '@/components/ui/panel'
import { listMovementHistoryYears } from '../movement-history/queries'
import { listSiteHistory } from './queries'
import { SITE_HISTORY_EMPTY_TEXT } from './labels'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

// showMovementLink: the Movement history tab lives on the admin-gated HR profile, so the standalone page (employees/[id]/site-history) turns it off
// for a viewer who cannot open that page; the movement years are then not read at all. profileBase: the HR profile's path, for a caller that renders
// this tab OUTSIDE the profile (the standalone page): the link must leave that page, a bare query string would just reload it. Inside the profile it is
// omitted and the link stays a query-only href on the profile itself.
export default async function SiteHistoryTab({ guardId, showMovementLink = true, profileBase = '' }: { guardId: string; showMovementLink?: boolean; profileBase?: string }) {
  const [rows, movementYears] = await Promise.all([listSiteHistory(guardId), showMovementLink ? listMovementHistoryYears(guardId) : Promise.resolve([])])
  // Only a pointer to the guard's own Movement history tab: no row is matched to a movement (the two records are not keyed together).
  const hasMovements = movementYears.length > 0

  return (
    <Panel
      title="Site history"
      actions={hasMovements ? (
        <a href={`${profileBase}?tab=movement-history&mh_year=${movementYears[0].year}`} className={cn('inline-flex items-center text-sm text-link hover:underline', TAP_MD)}>
          See this guard&apos;s Movement history
        </a>
      ) : undefined}
    >
      {rows.length === 0 ? (
        <EmptyState kind="nothing-yet" message={SITE_HISTORY_EMPTY_TEXT} />
      ) : (
        <ul className="divide-y">
          {rows.map((r) => (
            <li key={r.id} className="flex flex-col gap-1 py-2 text-sm md:flex-row md:items-baseline md:gap-4">
              <PhtDateTime value={r.changedAt} preset="medium" className="shrink-0 tabular-nums text-muted-foreground md:w-44" />
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 break-words">
                <span>{r.from}</span>
                <ArrowRight className="size-4 text-muted-foreground" aria-hidden="true" />
                <span className="sr-only">to</span>
                <span className="font-medium">{r.to}</span>
              </span>
              <span className="min-w-0 break-words text-muted-foreground md:ml-auto">{r.how}</span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  )
}
