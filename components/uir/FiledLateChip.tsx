// A small marker for a UIR filed or received late. Pure (no hooks, no clock), so it renders in server and client trees.
// "Filed late": the filing was more than one Manila day after the incident, judged on `filed_at` (the guard's Submit tap,
// kept through an offline replay), or on `created_at` for rows from before that column existed (the tooltip says so).
// "Synced late": `filed_at` says on time but the server only received the UIR more than one day after the incident (an
// offline save, or a client-claimed time). Shown with both times so a reviewer can judge it; `filed_at` is never trusted
// alone. Renders nothing when on time or when an instant is missing.
import { lateFilingMarker } from '@/lib/uir/late-filing'

const plural = (n: number) => `${n} day${n === 1 ? '' : 's'}`

export default function FiledLateChip({
  incidentAt,
  filedAt,
  createdAt,
  className = '',
}: {
  incidentAt: string | null | undefined
  /** `guard_uirs.filed_at`; null on rows filed before the column existed. */
  filedAt?: string | null
  createdAt?: string | null
  className?: string
}) {
  const marker = lateFilingMarker(incidentAt, filedAt, createdAt)
  if (!marker) return null
  if (marker.kind === 'synced-late') {
    return (
      <span
        title={`Filed on the phone ${plural(marker.filedDays)} after the incident, but received by the server ${plural(marker.receivedDays)} after (saved offline, or the phone's time was off)`}
        className={`inline-flex items-center rounded-full border border-gray-300 bg-gray-100 px-2 py-0.5 text-[11px] font-medium text-gray-700 whitespace-nowrap ${className}`}
      >
        Synced late
      </span>
    )
  }
  const received = marker.receivedDays !== null && marker.receivedDays !== marker.filedDays
    ? `; received ${plural(marker.receivedDays)} after`
    : ''
  const title = `Filed ${plural(marker.filedDays)} after the incident${marker.usedServerTime ? ' (time received by the server)' : received}`
  return (
    <span
      title={title}
      className={`inline-flex items-center rounded-full border border-orange-300 bg-orange-100 px-2 py-0.5 text-[11px] font-medium text-orange-700 whitespace-nowrap ${className}`}
    >
      Filed late
    </span>
  )
}
