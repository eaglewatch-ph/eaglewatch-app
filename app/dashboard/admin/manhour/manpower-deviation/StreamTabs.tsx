// app/dashboard/admin/manhour/manpower-deviation/StreamTabs.tsx
//
// Top-level navigation tabs for the Manpower Deviation surface. Five tabs
// covering the page's gapType branches. Server component — pure links so
// the active state stays accurate as the URL changes (no client state).

import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const TABS = [
  { id: 'all',        label: 'All Streams' },
  { id: 'extensions', label: 'Extensions' },
  { id: 'undertime',  label: 'Undertime' },
  { id: 'unmanned',   label: 'Unmanned' },
  { id: 'manhours',   label: 'Manhour Totals' },
] as const

export default function StreamTabs({ active }: { active: typeof TABS[number]['id'] }) {
  return (
    <nav aria-label="Manpower Deviation tabs" className="overflow-x-auto">
      <ul className="inline-flex min-w-full gap-1 border-b">
        {TABS.map((t) => {
          const isActive = t.id === active
          return (
            <li key={t.id}>
              <Link
                href={`?type=${t.id}`}
                aria-current={isActive ? 'page' : undefined}
                className={cn(
                  `inline-flex items-center whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium transition-colors ${
                    isActive
                      ? 'border-primary text-foreground'
                      : 'border-transparent text-muted-foreground hover:text-foreground hover:border-border'
                  }`,
                  TAP_MD,
                )}
              >
                {t.label}
              </Link>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}
