'use client'
// OfflineSaWhereToReport — shown on the /offline fallback page for SAs.
// Reads cached identity from IndexedDB and renders the SA's assigned stores
// (total count, per-client breakdown, scrollable list) with a freshness stamp.
// Returns null for non-SAs or when no cache / scope is available.
import { useAdmittedIdentity } from '@/lib/offline/use-admitted-identity'
import { formatPhtRelative } from '@/lib/datetime/pht'

export default function OfflineSaWhereToReport() {
  // The identity is shown only for the account the session cookie names right now (A0, A8.5):
  // nothing renders for unknown / signed-out / another account's record.
  const { identity: id, readAt: now } = useAdmittedIdentity()

  if (!id || id.employeeType !== 'sa' || !id.saScope) return null

  const { stores, clients } = id.saScope
  const savedAgo = formatPhtRelative(Math.floor(id.seededAt / 1000), Math.floor((now ?? id.seededAt) / 1000))

  // Per-client breakdown: count stores by bucket.
  const countByClient = stores.reduce<Record<string, number>>((acc, s) => {
    acc[s.client] = (acc[s.client] ?? 0) + 1
    return acc
  }, {})

  // Display label: "McDonalds" bucket → "McDonald's" for readability.
  function clientLabel(bucket: string): string {
    if (bucket === 'McDonalds') return "McDonald's"
    return bucket
  }

  // Render in the canonical client order (mirrors deriveSaClients).
  const CLIENT_ORDER = ['McDonalds', 'Planet Sports', 'Other']
  const breakdownParts = CLIENT_ORDER.filter((c) => countByClient[c] != null).map(
    (c) => `${clientLabel(c)} ${countByClient[c]}`,
  )
  // Fall back to whatever clients array contains if the order filter misses something.
  for (const c of clients) {
    if (!CLIENT_ORDER.includes(c) && countByClient[c] != null) {
      breakdownParts.push(`${clientLabel(c)} ${countByClient[c]}`)
    }
  }
  const breakdownLine = breakdownParts.join(' · ')

  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-gray-900">Your stores</h2>
        <span className="text-[10px] text-amber-600">Saved {savedAgo}</span>
      </div>
      <div className="mt-2 space-y-1 text-sm text-gray-700">
        <p className="font-medium text-gray-900">
          {stores.length} store{stores.length === 1 ? '' : 's'}
        </p>
        {breakdownLine && (
          <p className="text-xs text-gray-500">{breakdownLine}</p>
        )}
      </div>
      <ul className="mt-3 max-h-64 overflow-y-auto space-y-1">
        {stores.map((s) => (
          <li key={s.id} className="flex items-baseline justify-between gap-2 text-sm">
            <span className="text-gray-800">{s.name}</span>
            <span className="shrink-0 text-xs text-gray-400">{clientLabel(s.client)}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}
