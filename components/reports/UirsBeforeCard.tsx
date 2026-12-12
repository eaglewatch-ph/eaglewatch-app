// components/reports/UirsBeforeCard.tsx
// "UIRs at this site in the 7 days before" (spec §8). Rendered on the incident
// page and, in PR2, inside the stats detail panel. Server-loaded data in, no fetch.
import Link from 'next/link'
import { PhtDate } from '@/components/datetime/PhtDate'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import type { UirsBeforeResult } from '@/app/dashboard/reports/securityassistant/critical-incident/assign-actions'

const RISK_DOT: Record<string, string> = { blue: 'bg-blue-500', red: 'bg-red-500', orange: 'bg-orange-500', green: 'bg-green-500' }
const UIR_BASE = '/dashboard/reports/securityassistant/uir'

export default function UirsBeforeCard({ result, siteName }: { result: UirsBeforeResult; siteName: string | null }) {
  return (
    <div className="bg-white rounded-xl border border-gray-200 p-5 space-y-3">
      <div className="flex items-baseline justify-between gap-2">
        <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">UIRs at this site in the 7 days before</p>
        {'ok' in result && result.total > 0 && <span className="text-xs text-gray-500">{result.total.toLocaleString('en-PH')}</span>}
      </div>
      {'hidden' in result && <p className="text-sm text-gray-500">Not visible to you.</p>}
      {'error' in result && <p className="text-sm text-gray-500">Could not load the UIRs for this site.</p>}
      {'ok' in result && result.rows.length === 0 && (
        <p className="text-sm text-gray-500">{siteName ? `No UIRs were filed at ${siteName} in the week before.` : 'This incident has no site, so there is nothing to compare.'}</p>
      )}
      {'ok' in result && result.rows.length > 0 && (
        <ul className="divide-y divide-gray-100">
          {result.rows.map((u) => (
            <li key={u.id}>
              <Link href={`${UIR_BASE}/${u.id}`} className={`flex items-center gap-3 py-1.5 text-sm hover:bg-gray-50 ${TAP_ALWAYS}`}>
                <span className={`h-2 w-2 flex-none rounded-full ${RISK_DOT[u.risk ?? ''] ?? 'bg-gray-300'}`} aria-hidden="true" />
                <span className="font-mono text-xs text-gray-500">{u.ref ?? '—'}</span>
                <span className="text-gray-600"><PhtDate instant={u.incidentAt} /></span>
                <span className="flex-1 truncate text-gray-900">{u.type ?? '—'}</span>
                <span className="text-xs capitalize text-gray-500">{u.status.replace('_', ' ')}</span>
              </Link>
            </li>
          ))}
          {result.total > result.rows.length && (
            <li className="pt-2 text-xs text-gray-500">Showing the latest {result.rows.length} of {result.total}.</li>
          )}
        </ul>
      )}
    </div>
  )
}
