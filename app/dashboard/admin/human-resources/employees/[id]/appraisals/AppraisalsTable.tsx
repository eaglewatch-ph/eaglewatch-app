// app/dashboard/admin/human-resources/employees/[id]/appraisals/AppraisalsTable.tsx
'use client'

import type { RTColumn } from '@/components/cards/responsive-table'
import { StatusChip } from '@/components/ui/status-chip'
import { averageCriteriaScore } from '@/lib/employee-profile/appraisals'
import RecordTable, { day } from '../_shared/RecordTable'
import AttachmentLink from '../_shared/AttachmentLink'
import AppraisalRowActions from './AppraisalRowActions'
import type { Appraisal } from './queries'

const REC_LABEL: Record<string, string> = {
  retain: 'Retain', promote: 'Promote', retrain: 'Retrain', separate: 'Separate',
}
const wrap = (text: string | null) => <span className="break-words">{text ?? '—'}</span>

function rating(r: Appraisal): string {
  if (r.overall_rating != null) return `Overall ${r.overall_rating}`
  const avg = averageCriteriaScore(r.criteria_scores)
  return avg != null ? `Avg ${avg}` : '—'
}

/** The appraisals: phone list cards, a table from md with the attachment and row actions pinned right. Rows are plain data. */
export default function AppraisalsTable({
  rows, employeeId, canEdit,
}: { rows: Appraisal[]; employeeId: string; canEdit: boolean }) {
  const showActions = canEdit || rows.some((r) => r.attachment_path)
  const columns: RTColumn<Appraisal>[] = [
    {
      id: 'period',
      label: 'Period',
      card: 'name',
      tdClassName: 'whitespace-nowrap',
      render: (r) => <>{day(r.period_start)} – {day(r.period_end)}</>,
    },
    { id: 'rating', label: 'Rating', card: 'fact', tdClassName: 'whitespace-nowrap', render: (r) => rating(r) },
    { id: 'appraiser', label: 'Appraiser', render: (r) => wrap(r.appraiser_name) },
    { id: 'recommendation', label: 'Recommendation', render: (r) => (r.recommendation ? (REC_LABEL[r.recommendation] ?? r.recommendation) : '—') },
    { id: 'strengths', label: 'Strengths', render: (r) => wrap(r.strengths) },
    { id: 'improve', label: 'Improve', render: (r) => wrap(r.areas_for_improvement) },
    {
      id: 'status',
      label: 'Status',
      card: 'chip',
      tdClassName: 'whitespace-nowrap',
      render: (r) => (r.acknowledged_at
        ? <StatusChip tone="success">Acknowledged {day(r.acknowledged_at)}</StatusChip>
        : <StatusChip tone="neutral">Not acknowledged</StatusChip>),
    },
    ...(showActions
      ? [{
          id: 'actions',
          label: 'Actions',
          cardLabel: '',
          card: 'mainAction',
          pinEnd: '16rem',
          tdClassName: 'whitespace-nowrap',
          render: (r: Appraisal) => (
            <span className="inline-flex items-center gap-2 text-xs">
              {r.attachment_path && <AttachmentLink area="appraisals" employeeId={employeeId} path={r.attachment_path} ariaLabel="Open appraisal attachment">View attachment</AttachmentLink>}
              {canEdit && <AppraisalRowActions employeeId={employeeId} id={r.id} acknowledged={!!r.acknowledged_at} />}
            </span>
          ),
        } satisfies RTColumn<Appraisal>]
      : []),
  ]
  return <RecordTable columns={columns} rows={rows} />
}
