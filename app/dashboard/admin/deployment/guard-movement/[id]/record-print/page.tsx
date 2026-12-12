// app/dashboard/admin/deployment/guard-movement/[id]/record-print/page.tsx
//
// Print-friendly "Movement Record" sheet: the movement summary + the full
// Status History timeline (guard_movement_transition_audit), suitable for
// attaching to an HR / AWOL / disciplinary file. Distinct from /[id]/print —
// that one is the client-facing Assignment Order; this is the internal record
// (who filed it, who acknowledged/flagged it, when, and why). Reuses the same
// pure phrasing as the on-screen Status History strip.

import { createClient } from '@/lib/supabase/server'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { STATUS_LABELS, type StatusTone } from '@/components/admin/queue-page/tokens'
import { fmtDate } from '@/lib/movements/format'
import { resolveUserNames } from '@/lib/movements/resolve-user-names'
import { formatTransitionLine } from '../status-history-format'
import RecordPrintView from './RecordPrintView'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export const dynamic = 'force-dynamic'

export const metadata = { title: 'Movement Record' }

function statusLabel(s: string): string {
  return STATUS_LABELS[s as StatusTone] ?? s
}

type TransitionRow = {
  id: string
  from_status: string | null
  to_status: string
  actor_id: string | null
  actor_role: string | null
  reason: string | null
  occurred_at: string
}

export default async function MovementRecordPrintPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = await params
  const supabase = await createClient()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: report } = await (supabase as any)
    .from('guard_movement_reports')
    .select('id, movement_type, review_status, guard_id, detachment_id, effective_date, expected_return, notes, reviewer_notes, submitted_by, created_at, reviewed_at')
    .eq('id', id)
    .maybeSingle()

  if (!report) {
    return <div className="p-6 text-sm text-gray-500">Report not found.</div>
  }

  const [{ data: guardEmp }, { data: detachment }, { data: transRaw }] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('employees').select('full_name, guard_code, position').eq('id', report.guard_id).maybeSingle(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    report.detachment_id
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? (supabase as any).from('detachments').select('name').eq('id', report.detachment_id).maybeSingle()
      : Promise.resolve({ data: null }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('guard_movement_transition_audit')
      .select('id, from_status, to_status, actor_id, actor_role, reason, occurred_at')
      .eq('movement_id', id)
      .order('occurred_at', { ascending: true }),
  ])

  const transitions = (transRaw ?? []) as TransitionRow[]

  // Names for both the transition actors and the original submitter.
  const actorIds = transitions.map((t) => t.actor_id).filter(Boolean) as string[]
  const submitterIds = report.submitted_by ? [report.submitted_by as string] : []
  const names = await resolveUserNames(supabase as any, [...actorIds, ...submitterIds])

  // Pre-format the timeline server-side using the SAME pure phrasing as the
  // on-screen strip (PHT timestamps — formatPhtDateTime pins Asia/Manila and
  // joins date and time itself, so the client render is hydration-stable). The
  // view stays a dumb presenter.
  const timeline = transitions.map((t) => {
    const line = formatTransitionLine({
      fromStatus: t.from_status,
      toStatus: t.to_status,
      toLabel: statusLabel(t.to_status),
      actorName: t.actor_id ? (names.get(t.actor_id) ?? null) : null,
      actorRole: t.actor_role,
      reason: t.reason,
    })
    return { id: t.id, text: line.text, roleLabel: line.roleLabel, occurredAt: formatPhtDateTime(t.occurred_at, 'medium') }
  })

  return (
    <RecordPrintView
      movementLabel={MOVEMENT_LABEL[report.movement_type] ?? report.movement_type}
      statusLabel={statusLabel(report.review_status)}
      guard={{
        full_name: guardEmp?.full_name ?? '—',
        guard_code: guardEmp?.guard_code ?? '—',
        position: guardEmp?.position ?? '',
      }}
      detachment={detachment?.name ?? '—'}
      effectiveDate={fmtDate(report.effective_date)}
      expectedReturn={report.expected_return ? fmtDate(report.expected_return) : ''}
      reason={report.notes ?? ''}
      remarks={report.reviewer_notes ?? ''}
      submittedBy={report.submitted_by ? (names.get(report.submitted_by) ?? '—') : '—'}
      submittedAt={formatPhtDateTime(report.created_at, 'medium')}
      reference={report.id}
      timeline={timeline}
    />
  )
}
