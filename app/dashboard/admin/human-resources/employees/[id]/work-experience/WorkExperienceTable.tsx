// app/dashboard/admin/human-resources/employees/[id]/work-experience/WorkExperienceTable.tsx
'use client'

import type { RTColumn } from '@/components/cards/responsive-table'
import { StatusChip } from '@/components/ui/status-chip'
import RecordTable, { day } from '../_shared/RecordTable'
import AttachmentLink from '../_shared/AttachmentLink'
import DeleteWorkExperienceButton from './DeleteWorkExperienceButton'
import type { WorkExperience } from './queries'

const wrap = (text: string | null) => <span className="break-words">{text ?? '—'}</span>

/** The work experience records: phone list cards, a table from md with the attachment and delete pinned right. Rows are plain data. */
export default function WorkExperienceTable({
  rows, employeeId, canEdit,
}: { rows: WorkExperience[]; employeeId: string; canEdit: boolean }) {
  const showActions = canEdit || rows.some((r) => r.attachment_path)
  const columns: RTColumn<WorkExperience>[] = [
    {
      id: 'employer',
      label: 'Employer',
      card: 'name',
      render: (r) => (
        <>
          <span className="break-words font-medium text-foreground">{r.employer_name}</span>
          {r.position_title && <span className="block break-words text-xs text-muted-foreground">{r.position_title}</span>}
        </>
      ),
    },
    {
      id: 'dates',
      label: 'Dates',
      card: 'fact',
      tdClassName: 'whitespace-nowrap',
      render: (r) => <>{day(r.start_date)} → {r.end_date ? day(r.end_date) : 'present'}</>,
    },
    { id: 'location', label: 'Location', render: (r) => wrap(r.location) },
    {
      id: 'security',
      label: 'Security-industry',
      card: 'chip',
      render: (r) => (r.is_security_related ? <StatusChip tone="success">Security-industry</StatusChip> : '—'),
      cardRender: (r) => (r.is_security_related ? <StatusChip tone="success">Security-industry</StatusChip> : null),
    },
    { id: 'responsibilities', label: 'Responsibilities', render: (r) => wrap(r.responsibilities) },
    { id: 'left', label: 'Reason for leaving', render: (r) => wrap(r.reason_for_leaving) },
    ...(showActions
      ? [{
          id: 'actions',
          label: 'Actions',
          cardLabel: '',
          card: 'mainAction',
          pinEnd: '11rem',
          tdClassName: 'whitespace-nowrap',
          render: (r: WorkExperience) => (
            <span className="inline-flex items-center gap-2 text-xs">
              {r.attachment_path && <AttachmentLink area="work-experience" employeeId={employeeId} path={r.attachment_path} ariaLabel="Open work-experience attachment">View attachment</AttachmentLink>}
              {canEdit && <DeleteWorkExperienceButton employeeId={employeeId} id={r.id} />}
            </span>
          ),
        } satisfies RTColumn<WorkExperience>]
      : []),
  ]
  return <RecordTable columns={columns} rows={rows} />
}
