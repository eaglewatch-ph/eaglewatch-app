import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { SHARE_TABS, type ShareTab } from './config'

/** Horizontal tab strip for the Share Links hub. Switching tabs drops the
 *  `?show=all` filter (each tab starts on active-only). */
export default function ShareLinksTabBar({ active }: { active: ShareTab }) {
  return (
    <nav aria-label="Share Links tabs" className="border-b border-gray-200">
      <div className="flex items-center gap-0.5 -mb-px overflow-x-auto">
        {SHARE_TABS.map((t) => {
          const isActive = t.key === active
          return (
            <Link
              key={t.key}
              href={`?tab=${t.key}`}
              className={cn(
                `px-4 py-3 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                  isActive ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-500 hover:text-gray-800 hover:border-gray-300'
                }`,
                'inline-flex items-center',
                TAP_MD,
              )}
            >
              {t.label}
            </Link>
          )
        })}
      </div>
    </nav>
  )
}
