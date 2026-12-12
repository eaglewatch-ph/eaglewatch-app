'use client'
// OfflineGuardWhereToReport — shown on the /offline fallback page for guards.
// Reads cached identity from IndexedDB and renders the guard's "where to report"
// info (detachment, address, map link, supervisor call button, duty streak) with
// a freshness stamp, only for the signed-in account's own cached identity. Returns null for non-guards or when no cache is available.
import { useAdmittedIdentity } from '@/lib/offline/use-admitted-identity'
import { formatPhtRelative } from '@/lib/datetime/pht'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export default function OfflineGuardWhereToReport() {
  // The identity is shown only for the account the session cookie names right now (A0, A8.5):
  // nothing renders for unknown / signed-out / another account's record.
  const { identity: id, readAt: now } = useAdmittedIdentity()

  if (!id || id.employeeType !== 'guard') return null

  const w = id.whereToReport
  const savedAgo = formatPhtRelative(Math.floor(id.seededAt / 1000), Math.floor((now ?? id.seededAt) / 1000))

  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-gray-900">Where to report</h2>
        <span className="text-[10px] text-amber-600">Saved {savedAgo}</span>
      </div>
      <div className="mt-2 space-y-1 text-sm text-gray-700">
        {id.detachmentName && (
          <p className="font-medium text-gray-900">{id.detachmentName}</p>
        )}
        {id.shift && (
          <p className="text-xs text-gray-500">{id.shift} shift</p>
        )}
        {w?.address && (
          <p className="text-gray-600">{w.address}</p>
        )}
        {w?.mapHref && (
          <a
            href={w.mapHref}
            target="_blank"
            rel="noopener noreferrer"
            // a Link/anchor is a non-replaced inline box — inline-flex makes min-height apply.
            className={`inline-flex items-center text-xs font-medium text-blue-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${TAP_ALWAYS}`}
          >
            Open in Maps &rarr;
          </a>
        )}
        {typeof id.dutyStreak === 'number' && id.dutyStreak > 0 && (
          <p className="text-xs text-gray-500">
            Duty streak (saved): {id.dutyStreak} day{id.dutyStreak === 1 ? '' : 's'}
          </p>
        )}
        {w?.supervisorPhone && (
          <a
            href={`tel:${w.supervisorPhone.replace(/[^\d+]/g, '')}`}
            className={`mt-2 inline-block rounded-lg bg-blue-600 px-3 py-2 text-xs font-semibold text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${TAP_ALWAYS}`}
          >
            Call supervisor{w.supervisorName ? ` (${w.supervisorName})` : ''}
          </a>
        )}
      </div>
    </div>
  )
}
