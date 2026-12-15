// app/dashboard/admin/human-resources/employees/[id]/appraisals/AppraisalsTable.tsx
'use client'

import type { RTColumn } from '@/components/cards/responsive-table'
import { StatusChip } from '@/components/ui/status-chip'
import RecordTable, { day } from '../_shared/RecordTable'
import AttachmentLink from '../_shared/AttachmentLink'
import AppraisalRowActions from './AppraisalRowActions'

/** Only what the table renders: the server projects each row to this (rating already worked out; no criteria scores or creator name cross to the client). */
export type AppraisalRow = {
  id: string
  period_start: string
  period_end: string
  rating: string
  appraiser_name: string | null
  recommendation: string | null
  strengths: string | null
  areas_for_improvement: string | null
  attachment_path: string | null
  acknowledged_at: string | null
}

const REC_LABEL: Record<string, string> = {
  retain: 'Retain', promote: 'Promote', retrain: 'Retrain', separate: 'Separate',
}
const wrap = (text: string | null) => <span className="break-words">{text ?? '—'}</span>

/** The appraisals: phone list cards, a table from md with the attachment and row actions pinned right. Rows are plain data. */
export default function AppraisalsTable({
  rows, employeeId, canEdit,
}: { rows: AppraisalRow[]; employeeId: string; canEdit: boolean }) {
  const showActions = canEdit || rows.some((r) => r.attachment_path)
  const columns: RTColumn<AppraisalRow>[] = [
    {
      id: 'period',
      label: 'Period',
      card: 'name',
      tdClassName: 'whitespace-nowrap',
      render: (r) => <>{day(r.period_start)} – {day(r.period_end)}</>,
    },
    { id: 'rating', label: 'Rating', card: 'fact', tdClassName: 'whitespace-nowrap', render: (r) => r.rating },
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
          render: (r: AppraisalRow) => (
            <span className="inline-flex flex-wrap items-center gap-2 text-xs">
              {r.attachment_path && <AttachmentLink area="appraisals" employeeId={employeeId} path={r.attachment_path} ariaLabel="Open appraisal attachment">View attachment</AttachmentLink>}
              {canEdit && <AppraisalRowActions employeeId={employeeId} id={r.id} acknowledged={!!r.acknowledged_at} />}
            </span>
          ),
        } satisfies RTColumn<AppraisalRow>]
      : []),
  ]
  return <RecordTable columns={columns} rows={rows} />
}
