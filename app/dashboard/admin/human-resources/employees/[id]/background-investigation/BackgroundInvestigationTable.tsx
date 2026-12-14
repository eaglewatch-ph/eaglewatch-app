// app/dashboard/admin/human-resources/employees/[id]/background-investigation/BackgroundInvestigationTable.tsx
'use client'

import type { RTColumn } from '@/components/cards/responsive-table'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { clearanceCompleteness } from '@/lib/employee-profile/background-investigation'
import RecordTable, { day } from '../_shared/RecordTable'
import AttachmentLink from '../_shared/AttachmentLink'
import DeleteBackgroundInvestigationButton from './DeleteBackgroundInvestigationButton'
import type { BackgroundInvestigation } from './queries'

const STATUS_TONE: Record<string, StatusTone> = {
  pending: 'neutral', in_progress: 'warning', cleared: 'success', flagged: 'danger',
}
const wrap = (text: string | null) => <span className="break-words">{text ?? '—'}</span>

/** The background investigations: phone list cards, a table from md with the attachment and delete pinned right. Rows are plain data. */
export default function BackgroundInvestigationTable({
  rows, employeeId, canEdit,
}: { rows: BackgroundInvestigation[]; employeeId: string; canEdit: boolean }) {
  const showActions = canEdit || rows.some((r) => r.attachment_path)
  const columns: RTColumn<BackgroundInvestigation>[] = [
    {
      id: 'status',
      label: 'Status',
      card: 'name',
      render: (r) => <StatusChip tone={STATUS_TONE[r.overall_status] ?? 'neutral'}>{r.overall_status.replace(/_/g, ' ')}</StatusChip>,
    },
    {
      id: 'clearances',
      label: 'Clearances',
      card: 'fact',
      render: (r) => {
        const c = clearanceCompleteness(r)
        return <span className="break-words">{c.done}/{c.total}{c.missing.length ? ` · missing: ${c.missing.join(', ')}` : ''}</span>
      },
    },
    {
      id: 'nbi',
      label: 'NBI',
      tdClassName: 'whitespace-nowrap',
      render: (r) => <>{day(r.nbi_clearance_date)}{r.nbi_clearance_number ? ` (${r.nbi_clearance_number})` : ''}</>,
    },
    { id: 'police', label: 'Police', tdClassName: 'whitespace-nowrap', render: (r) => day(r.police_clearance_date) },
    { id: 'barangay', label: 'Barangay', tdClassName: 'whitespace-nowrap', render: (r) => day(r.barangay_clearance_date) },
    {
      id: 'drug',
      label: 'Drug test',
      tdClassName: 'whitespace-nowrap',
      render: (r) => <>{day(r.drug_test_date)}{r.drug_test_result ? ` — ${r.drug_test_result}` : ''}</>,
    },
    {
      id: 'references',
      label: 'References',
      render: (r) => wrap(r.character_references.length > 0 ? r.character_references.map((ref) => ref.name).join(', ') : null),
    },
    { id: 'findings', label: 'Findings', render: (r) => wrap(r.findings_summary) },
    {
      id: 'conducted',
      label: 'Conducted by',
      render: (r) => (
        <>
          {wrap(r.conducted_by)}
          {r.completed_at && <span className="block text-xs text-muted-foreground">completed {day(r.completed_at)}</span>}
        </>
      ),
    },
    ...(showActions
      ? [{
          id: 'actions',
          label: 'Actions',
          cardLabel: '',
          card: 'mainAction',
          pinEnd: '11rem',
          tdClassName: 'whitespace-nowrap',
          render: (r: BackgroundInvestigation) => (
            <span className="inline-flex items-center gap-2 text-xs">
              {r.attachment_path && <AttachmentLink area="background-investigation" employeeId={employeeId} path={r.attachment_path} ariaLabel="Open background-investigation attachment">View attachment</AttachmentLink>}
              {canEdit && <DeleteBackgroundInvestigationButton employeeId={employeeId} id={r.id} />}
            </span>
          ),
        } satisfies RTColumn<BackgroundInvestigation>]
      : []),
  ]
  return <RecordTable columns={columns} rows={rows} />
}
