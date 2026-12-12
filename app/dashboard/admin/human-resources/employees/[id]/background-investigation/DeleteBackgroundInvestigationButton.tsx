// app/dashboard/admin/human-resources/employees/[id]/background-investigation/DeleteBackgroundInvestigationButton.tsx
'use client'

import { deleteBackgroundInvestigation } from './actions'
import ConfirmDeleteButton from '../_shared/ConfirmDeleteButton'

export default function DeleteBackgroundInvestigationButton({ employeeId, id }: { employeeId: string; id: string }) {
  return (
    <ConfirmDeleteButton
      what="this background investigation"
      action={() => {
        const fd = new FormData(); fd.set('employee_id', employeeId); fd.set('id', id)
        return deleteBackgroundInvestigation(fd)
      }}
    />
  )
}
