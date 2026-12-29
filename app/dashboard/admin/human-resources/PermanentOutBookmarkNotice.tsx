'use client'

// Shown on the Supervisors / Security Assistants roster when the URL carries a
// `?status=<permanent-out>` filter (e.g. an old `?status=resigned` bookmark).
// Those rosters hide permanent-out personnel (their detachment_supervisors rows
// persist as the historical record — PR #634), so such a filter always returns
// zero rows and reads as "broken". The record moved to the Permanent Out tab —
// point the user there. Renders nothing for any non-permanent-out status.
import Link from 'next/link'
import { STATUS_LABELS } from '@/lib/employees'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { cancelUrlDraftsOnTab } from '@/lib/url-draft-registry'
import type { EmployeeStatus } from '@/types/master-lists'

export default function PermanentOutBookmarkNotice({
  status,
  permanentOutHref,
}: {
  status: string | undefined
  permanentOutHref: string
}) {
  if (!isPermanentOutStatus(status)) return null
  const label = STATUS_LABELS[status as EmployeeStatus] ?? status

  return (
    <div
      role="status"
      className="mb-3 flex items-start gap-2 rounded-lg border bg-warning-bg px-3 py-2.5 text-sm text-warning-fg"
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 20 20"
        fill="currentColor"
        className="mt-0.5 h-4 w-4 flex-shrink-0 text-warning-fg"
      >
        <path
          fillRule="evenodd"
          d="M18 10A8 8 0 1 1 2 10a8 8 0 0 1 16 0Zm-7-4a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM9 9a1 1 0 0 0 0 2v3a1 1 0 0 0 1 1h1a1 1 0 1 0 0-2v-3a1 1 0 0 0-1-1H9Z"
          clipRule="evenodd"
        />
      </svg>
      <div>
        <p className="font-medium">
          “{label}” personnel now live in the Permanent Out tab.
        </p>
        <p className="mt-0.5">
          This roster hides permanent-out supervisors, so filtering it by
          “{label}” always shows nothing.{' '}
          {/* tap-ok: inline prose link mid-sentence — 44px would break the paragraph */}
          <Link
            href={permanentOutHref}
            onNavigate={() => cancelUrlDraftsOnTab(permanentOutHref)}
            className="font-semibold underline underline-offset-2 hover:no-underline"
          >
            Open the Permanent Out tab →
          </Link>
        </p>
      </div>
    </div>
  )
}
