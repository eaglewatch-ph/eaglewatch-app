// app/dashboard/admin/human-resources/employees/[id]/uniform-releases/UniformReleasesTable.tsx
'use client'

import type { RTColumn } from '@/components/cards/responsive-table'
import { StatusChip } from '@/components/ui/status-chip'
import RecordTable, { day } from '../_shared/RecordTable'
import AttachmentLink from '../_shared/AttachmentLink'
import ReturnUniformReleaseButton from './ReturnUniformReleaseButton'
import DeleteUniformReleaseButton from './DeleteUniformReleaseButton'
import { peso } from '@/lib/employee-profile/uniform-releases'
import type { UniformRelease } from './queries'

const wrap = (text: string | null) => <span className="break-words">{text ?? '—'}</span>

/** The uniform releases: phone list cards, a table from md with the attachment, return and delete pinned right. Rows are plain data. */
export default function UniformReleasesTable({
  rows, employeeId, canEdit,
}: { rows: UniformRelease[]; employeeId: string; canEdit: boolean }) {
  const columns: RTColumn<UniformRelease>[] = [
    {
      id: 'item',
      label: 'Item',
      card: 'name',
      render: (r) => (
        <>
          <span className="break-words font-medium text-foreground">{r.item_name}</span>
          {(r.item_category || r.size) && (
            <span className="block break-words text-xs text-muted-foreground">
              {[r.item_category, r.size ? `size ${r.size}` : null].filter(Boolean).join(' · ')}
            </span>
          )}
        </>
      ),
    },
    {
      id: 'qty',
      label: 'Qty / value',
      card: 'fact',
      tdClassName: 'whitespace-nowrap',
      render: (r) => `×${r.quantity}${r.unit_value != null ? ` · ${peso(r.unit_value)}` : ''}`,
    },
    {
      id: 'issued',
      label: 'Issued',
      render: (r) => <>{day(r.issued_at)}{r.condition_on_issue ? ` (${r.condition_on_issue})` : ''}</>,
    },
    {
      id: 'returned',
      label: 'Returned',
      card: 'chip',
      render: (r) => (r.returned_at
        ? <StatusChip tone="success">Returned {day(r.returned_at)}{r.return_condition ? ` (${r.return_condition})` : ''}</StatusChip>
        : <StatusChip tone="warning">Outstanding</StatusChip>),
    },
    { id: 'remarks', label: 'Remarks', render: (r) => wrap(r.remarks) },
    { id: 'recorded', label: 'Recorded by', render: (r) => wrap(r.created_by_name) },
    ...(canEdit || rows.some((r) => r.attachment_path)
      ? [{
          id: 'actions',
          label: 'Actions',
          cardLabel: '',
          card: 'mainAction',
          pinEnd: '16rem',
          render: (r: UniformRelease) => (
            <span className="inline-flex flex-wrap items-center gap-2 text-xs">
              {r.attachment_path && <AttachmentLink area="uniform-releases" employeeId={employeeId} path={r.attachment_path} ariaLabel="Open uniform-release attachment">View attachment</AttachmentLink>}
              {canEdit && !r.returned_at && <ReturnUniformReleaseButton employeeId={employeeId} id={r.id} />}
              {canEdit && <DeleteUniformReleaseButton employeeId={employeeId} id={r.id} />}
            </span>
          ),
        } satisfies RTColumn<UniformRelease>]
      : []),
  ]
  return <RecordTable columns={columns} rows={rows} />
}
