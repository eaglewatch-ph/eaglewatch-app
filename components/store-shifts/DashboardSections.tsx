// Small pieces both Dashboards share: the SA names in To fix, the link cells into Territories, and the closing panel.
import Link from 'next/link'
import { Filter } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import type { SaRef } from '@/lib/mcdo-stores/sa-name'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export const DRILL_LINK = cn(TAP_MD, 'inline-flex items-center text-link underline')

/**
 * SA names in the To fix panel, one per person ("Last, First" holds a comma: never split a joined string). A viewer who
 * may open employee profiles gets the name as a link plus a filter button; otherwise the name filters the panel.
 */
export function ToFixSaNames({ refs, onFilter, canViewEmployees }: { refs: SaRef[]; onFilter: (name: string) => void; canViewEmployees: boolean }) {
  return refs.map((ref, i) => (
    <span key={ref.name}>
      {i > 0 && ', '}
      {canViewEmployees && ref.employeeId != null ? (
        <span className="inline-flex items-center gap-1">
          <Link
            href={`/dashboard/admin/human-resources/employees/${ref.employeeId}`}
            target="_blank"
            rel="noopener"
            title={`Open ${ref.name}'s profile (new tab)`}
            className={cn(TAP_MD, 'inline-flex items-center hover:text-link hover:underline')}
          >
            {ref.name}
          </Link>
          <button
            type="button"
            onClick={() => onFilter(ref.name)}
            title={`Filter to ${ref.name}`}
            aria-label={`Filter to ${ref.name}`}
            className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center text-muted-foreground hover:text-link')}
          >
            <Filter className="size-3" aria-hidden="true" />
          </button>
        </span>
      ) : (
        <button
          type="button"
          onClick={() => onFilter(ref.name)}
          title={`Filter to ${ref.name}`}
          aria-label={`Filter to ${ref.name}`}
          className={cn(TAP_MD, 'inline-flex items-center hover:text-link hover:underline')}
        >
          {ref.name}
        </button>
      )}
    </span>
  ))
}

/** Where the SA workload table and the store list went. */
export function TerritoriesPanel({ href }: { href: string }) {
  return (
    <Panel className="flex flex-wrap items-center justify-between gap-3 print:hidden">
      <div className="min-w-0">
        <h2 className="text-base font-semibold">Looking for a store or an SA?</h2>
        <p className="text-sm text-muted-foreground">The SA workload table and the store list are one list on Territories, beside the map.</p>
      </div>
      <Button asChild className={TAP_MD}>
        <Link href={href}>Open Territories</Link>
      </Button>
    </Panel>
  )
}
