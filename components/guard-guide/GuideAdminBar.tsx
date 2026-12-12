import Link from 'next/link'
import { Eye } from 'lucide-react'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

const GUIDE_PATH = '/dashboard/reports/guard/guide'

const SEGMENT = `${TAP_ALWAYS} inline-flex items-center justify-center rounded-md px-4 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500`

/**
 * Admin-tier controls on the guide index: which view you are in (all topics, or the guard preview), a
 * two-option switch between them, and whether guards, supervisors and SAs can open the guide yet.
 */
export function GuideAdminBar({ previewGuard, guideEnabled }: { previewGuard: boolean; guideEnabled: boolean }) {
  const options = [
    { label: 'All topics', href: GUIDE_PATH, active: !previewGuard },
    { label: 'Guard view', href: `${GUIDE_PATH}?audience=guard`, active: previewGuard },
  ]
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-indigo-100 bg-indigo-50/60 p-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
      <p className="flex items-center gap-2 text-sm font-medium text-indigo-800">
        <Eye aria-hidden="true" className="h-5 w-5 shrink-0" />
        {previewGuard ? 'Previewing as a guard' : 'Admin view'}
      </p>
      <nav aria-label="Guide view" className="inline-flex w-full rounded-lg border border-indigo-200 bg-white p-0.5 sm:w-auto">
        {options.map((o) => (
          <Link
            key={o.label}
            href={o.href}
            aria-current={o.active ? 'page' : undefined}
            className={`${SEGMENT} flex-1 sm:flex-none ${o.active ? 'bg-indigo-600 text-white' : 'text-indigo-800 active:bg-indigo-100 md:hover:bg-indigo-50'}`}
          >
            {o.label}
          </Link>
        ))}
      </nav>
      {guideEnabled ? (
        <p className="rounded-lg bg-green-100 px-3 py-1.5 text-xs font-medium text-green-800">
          Live for guards, supervisors and SAs.
        </p>
      ) : (
        <p className="rounded-lg bg-amber-100 px-3 py-1.5 text-xs font-medium text-amber-900">
          Not live yet: guards, supervisors and SAs can&apos;t open the guide.
        </p>
      )}
    </div>
  )
}
