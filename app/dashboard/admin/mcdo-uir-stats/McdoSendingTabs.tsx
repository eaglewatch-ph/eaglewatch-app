// The McDo UIR Stats views as one tab bar (Overview · Progress · Held · Franchise · Settings · Alerts). Server-safe: plain links, no hooks; every
// tab's page renders it, so the nav cannot drift between them. The tab bar scrolls sideways inside itself on a phone.
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { MCDO_ADMIN_PATHS } from '@/lib/mcdo-form/routes'

export type McdoSendingTab = 'overview' | 'progress' | 'held' | 'franchise' | 'settings' | 'alerts'

const TABS: { key: McdoSendingTab; href: string; label: string }[] = [
  { key: 'overview', href: MCDO_ADMIN_PATHS.overview, label: 'Overview' },
  { key: 'progress', href: MCDO_ADMIN_PATHS.progress, label: 'Progress' },
  { key: 'held', href: MCDO_ADMIN_PATHS.held, label: 'Held' },
  { key: 'franchise', href: MCDO_ADMIN_PATHS.franchise, label: 'Franchise' },
  { key: 'settings', href: MCDO_ADMIN_PATHS.settings, label: 'Settings' },
  { key: 'alerts', href: MCDO_ADMIN_PATHS.alerts, label: 'Alerts' },
]

export type McdoTabCounts = {
  /** Reports that need a person on Overview (failed + uncertain + AI tidy-up failed). */
  attention?: number | null
  held?: number | null
  /** Franchise reports (never sent) the viewer can see. */
  franchise?: number | null
}

/** A count badge shows only for a known, positive number: null / undefined is unknown (not zero) and 0 needs no badge. */
const badge = (n: number | null | undefined): string => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? ` (${n})` : '')

export default function McdoSendingTabs({ active, counts }: { active: McdoSendingTab; counts?: McdoTabCounts }) {
  return (
    <nav className="flex gap-2 overflow-x-auto border-b border-gray-200" aria-label="McDo UIR Stats views">
      {TABS.map((t) => {
        const label = t.key === 'overview' ? `${t.label}${badge(counts?.attention)}` : t.key === 'held' ? `${t.label}${badge(counts?.held)}` : t.key === 'franchise' ? `${t.label}${badge(counts?.franchise)}` : t.label
        return t.key === active ? (
          <span key={t.key} aria-current="page" className="whitespace-nowrap border-b-2 border-gray-900 px-3 py-2 text-sm font-medium text-gray-900">
            {label}
          </span>
        ) : (
          <Link
            key={t.key}
            href={t.href}
            className={cn('inline-flex items-center whitespace-nowrap border-b-2 border-transparent px-3 py-2 text-sm text-gray-600 outline-none hover:text-gray-900 focus-visible:ring-2 focus-visible:ring-blue-500', TAP_MD)}
          >
            {label}
          </Link>
        )
      })}
    </nav>
  )
}
