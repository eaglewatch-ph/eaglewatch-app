import type { EpisodeWithContext } from '@/lib/episodes/types'
import { EpisodeEditDialog } from '@/components/admin/profile/EpisodeEditDialog'

const REASON_LABEL: Record<NonNullable<EpisodeWithContext['exit_reason']>, string> = {
  resigned:        'Resigned',
  dismissed:       'Dismissed',
  backout:         'Back-out',
  awol_permanent:  'AWOL (permanent)',
  deceased:        'Deceased',
  unknown_legacy:  'Legacy (no dates)',
}

function formatDate(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-PH', {
    year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC',
  })
}

export default function EmploymentHistoryTimeline({
  episodes,
  currentEmployeeId,
  editable = false,
}: {
  episodes: EpisodeWithContext[]
  /** profile's employees.id; episodes with employee_id !== this are siblings */
  currentEmployeeId: string
  /** Admin + HR-section-edit only — computed by the server parent. */
  editable?: boolean
}) {
  if (episodes.length === 0) {
    return (
      <div className="text-sm text-gray-500 py-4">
        No employment episodes on file.
      </div>
    )
  }

  return (
    <ol className="space-y-3 relative">
      {episodes.map((ep) => {
        const isOpen = ep.exit_reason === null
        const isLegacy = ep.exit_reason === 'unknown_legacy'
        const fromSibling = ep.employee_id !== currentEmployeeId
        return (
          <li key={ep.id} className="relative pl-6">
            <span
              className={`absolute left-0 top-2 w-3 h-3 rounded-full ${
                isOpen ? 'bg-green-500' : isLegacy ? 'bg-gray-300' : 'bg-gray-500'
              }`}
              aria-hidden
            />
            <div className="flex items-baseline gap-2 flex-wrap">
              <span className="font-medium text-gray-900 text-sm">
                {formatDate(ep.start_date)} → {isOpen ? 'present' : formatDate(ep.end_date)}
              </span>
              <span
                className={`text-xs px-2 py-0.5 rounded-full ${
                  isOpen
                    ? 'bg-green-100 text-green-800'
                    : isLegacy
                    ? 'bg-gray-100 text-gray-600'
                    : 'bg-gray-100 text-gray-800'
                }`}
              >
                {isOpen ? 'Open' : REASON_LABEL[ep.exit_reason!]}
              </span>
              {editable && (
                <EpisodeEditDialog
                  episodeId={ep.id}
                  startDate={ep.start_date}
                  endDate={ep.end_date}
                  exitReason={ep.exit_reason}
                  source={ep.source}
                  otherRanges={episodes
                    .filter(o => o.id !== ep.id && o.start_date !== null)
                    .map(o => ({ start: o.start_date!, end: o.end_date }))}
                />
              )}
            </div>
            <div className="text-sm text-gray-600 mt-0.5">
              {ep.guard_code && (
                <span className="font-mono text-xs mr-2">Code: {ep.guard_code}</span>
              )}
              {ep.detachment_name && <span className="mr-2">· {ep.detachment_name}</span>}
              {ep.position && <span>· {ep.position}</span>}
            </div>
            {fromSibling && (
              <div className="text-[11px] text-gray-400 mt-0.5">
                (under a different record: {ep.episode_for_name})
              </div>
            )}
          </li>
        )
      })}
    </ol>
  )
}
