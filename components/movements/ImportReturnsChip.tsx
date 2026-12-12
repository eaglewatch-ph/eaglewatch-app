// components/movements/ImportReturnsChip.tsx
//
// [X2] The removable chip above the Guard Movement queue while it is narrowed to "the returns a roster import filed"
// (?source=roster-import-returns&created_from&created_to). Server-renderable and pure: the label and the remove link come
// from lib/movements/import-returns-filter.ts, so the chip, "select all matching" and the CSV export name the same filter.
// Removing it is a plain link (the filter is a server-read param), which also drops created_from/created_to.

import { X } from 'lucide-react'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import {
  importReturnsChipLabel,
  withoutImportReturnsHref,
  type GmImportReturns,
} from '@/lib/movements/import-returns-filter'

export default function ImportReturnsChip({
  span,
  searchParams,
}: {
  span: GmImportReturns
  /** The page's current search params; the remove link keeps every one except the filter's own three. */
  searchParams: Record<string, string | string[] | undefined>
}) {
  const label = importReturnsChipLabel(span)
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="import-returns-chip">
      <span className="inline-flex items-center gap-1 rounded-full border border-blue-200 bg-blue-50 py-0.5 pl-2.5 pr-1 font-medium text-blue-800">
        {label}
        <a
          href={withoutImportReturnsHref(searchParams)}
          aria-label={`Remove filter: ${label}`}
          className={cn(
            TAP_ICON_MD,
            'inline-flex items-center justify-center rounded-full p-0.5 text-blue-700 hover:bg-blue-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500',
          )}
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </a>
      </span>
      <span className="text-gray-500">Showing only the assignment orders and borrowed returns that import filed.</span>
    </div>
  )
}
