// app/dashboard/admin/deployment/guard-request/[id]/ActivitySidebar.tsx
//
// Right-rail sidebar showing the audit timeline (oldest at top, matching
// the (request_id, occurred_at) ASC index sort), plus a small meta block
// below the timeline (request ID monospace, detachment, approval date if
// approved).
//
// The initial INSERT audit row has from_status=null. Render that as
// "Filed" rather than "→ pending" so the timeline reads naturally.

import type { RequestStatus, ActorRole } from '@/lib/guard-requests/types'
import { Panel } from '@/components/ui/panel'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PhtDate } from '@/components/datetime/PhtDate'

type AuditRow = {
  from_status: RequestStatus | null
  to_status: RequestStatus
  actor_id: string | null
  actor_role: ActorRole
  /** profiles.full_name of actor_id, resolved by the page; null when there is no actor_id or no name. */
  actor_name?: string | null
  reason: string | null
  occurred_at: string
}

type Request = {
  id: string
  status: string
  detachment_id: string
  approved_at: string | null
  materialized_movement_id: string | null
  detachments?: { name: string | null; area: string | null } | null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [k: string]: any
}

const STATUS_LABELS: Record<RequestStatus, string> = {
  pending: 'Pending',
  flagged: 'Flagged',
  cancelled: 'Cancelled',
  approved: 'Approved',
}

const ACTOR_LABELS: Record<ActorRole, string> = {
  supervisor: 'Supervisor',
  admin: 'Admin',
  cron: 'System',
}

function formatRelative(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const diffMs = Date.now() - d.getTime()
  const sec = Math.round(diffMs / 1000)
  if (sec < 60) return `${sec}s ago`
  const min = Math.round(sec / 60)
  if (min < 60) return `${min}m ago`
  const hr = Math.round(min / 60)
  if (hr < 24) return `${hr}h ago`
  const day = Math.round(hr / 24)
  if (day < 30) return `${day}d ago`
  return d.toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'Asia/Manila' })
}

/** "Jane Doe (Supervisor)"; a system row that carries an actor (the co-guard votes reset, written by a trigger under the 'cron' label) reads "System (caused by Jane Doe)". */
function describeActor(row: AuditRow): string {
  const label = ACTOR_LABELS[row.actor_role]
  if (!row.actor_name) return label
  return row.actor_role === 'cron' ? `${label} (caused by ${row.actor_name})` : `${row.actor_name} (${label})`
}

function describeTransition(row: AuditRow): string {
  if (row.from_status === null) return 'Filed'
  return `${STATUS_LABELS[row.from_status]} → ${STATUS_LABELS[row.to_status]}`
}

export default function ActivitySidebar({
  request,
  audit,
  auditFailed = false,
}: {
  request: Request
  audit: AuditRow[]
  /** The audit read failed: say so, never "No activity yet." for a request that has a history. */
  auditFailed?: boolean
}) {
  return (
    <aside className="space-y-4">
      <Panel title="Activity">
        {auditFailed ? (
          <LoadFailedAlert what="the activity" />
        ) : audit.length === 0 ? (
          <p className="text-sm text-muted-foreground">No activity yet.</p>
        ) : (
          <ol className="space-y-3">
            {audit.map((row, i) => (
              <li
                key={`${row.occurred_at}-${i}`}
                className="-ml-px border-l-2 pl-3 text-xs"
              >
                <div className="font-semibold text-foreground">
                  {describeTransition(row)}
                </div>
                <div className="text-muted-foreground">
                  {describeActor(row)} · {formatRelative(row.occurred_at)}
                </div>
                {row.reason && (
                  <div className="mt-1 whitespace-pre-wrap break-words text-foreground">
                    “{row.reason}”
                  </div>
                )}
              </li>
            ))}
          </ol>
        )}
      </Panel>

      <Panel title="Meta">
        <div className="space-y-2 text-xs">
          <div>
            <div className="font-semibold uppercase tracking-wide text-muted-foreground">
              Request ID
            </div>
            <div className="break-all font-mono text-foreground">{request.id}</div>
          </div>
          <div>
            <div className="font-semibold uppercase tracking-wide text-muted-foreground">
              Detachment
            </div>
            <div className="text-foreground">{request.detachments?.name ?? '—'}</div>
          </div>
          {request.status === 'approved' && (
            <div>
              <div className="font-semibold uppercase tracking-wide text-muted-foreground">
                Approved on
              </div>
              <div className="text-foreground">
                {request.approved_at ? <PhtDate instant={request.approved_at} /> : '—'}
              </div>
              {!request.materialized_movement_id && (
                <div className="text-muted-foreground">Not started yet</div>
              )}
            </div>
          )}
        </div>
      </Panel>
    </aside>
  )
}
