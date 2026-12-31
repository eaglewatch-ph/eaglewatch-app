import Link from 'next/link'
import { ChevronRight, OctagonAlert, TriangleAlert } from 'lucide-react'
import type { TodoRow } from '@/lib/supervisors-portal/home-cards'
import { STATUS_TONE_CLASS } from '@/components/ui/status-chip'
import { cn } from '@/lib/utils'

/** The Dashboard's to-do rows. Each whole row is the link to the tab where the work is done. */
export default function TodoList({ rows }: { rows: TodoRow[] }) {
  if (rows.length === 0) {
    return <p className="rounded-lg border bg-card p-4 text-sm text-muted-foreground">Nothing needs you right now.</p>
  }
  return (
    <ul className="space-y-2">
      {rows.map((row) => {
        const Icon = row.severity === 'danger' ? OctagonAlert : TriangleAlert
        return (
          <li key={row.key}>
            <Link href={row.href} className="relative flex min-h-11 items-start gap-3 rounded-lg border bg-card p-3 hover:bg-muted">
              <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-md', STATUS_TONE_CLASS[row.severity])}>
                <Icon className="size-4" aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1 break-words">
                <span className="block text-sm font-medium text-foreground">
                  {row.severity === 'danger' && <span className="sr-only">Urgent: </span>}
                  {row.text}
                </span>
                {row.details.map((line, i) => (
                  <span key={i} className="block text-xs text-muted-foreground">{line}</span>
                ))}
                {row.more > 0 && <span className="block text-xs text-muted-foreground">and {row.more} more</span>}
              </span>
              <ChevronRight className="size-5 shrink-0 self-center text-muted-foreground" aria-hidden="true" />
            </Link>
          </li>
        )
      })}
    </ul>
  )
}
