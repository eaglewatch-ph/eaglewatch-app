// app/dashboard/admin/human-resources/employees/[id]/uniform-releases/DeleteUniformReleaseButton.tsx
'use client'

import { deleteUniformRelease } from './actions'
import ConfirmDeleteButton from '../_shared/ConfirmDeleteButton'

export default function DeleteUniformReleaseButton({ employeeId, id }: { employeeId: string; id: string }) {
  return (
    <ConfirmDeleteButton
      what="this uniform release record"
      action={() => {
        const fd = new FormData(); fd.set('employee_id', employeeId); fd.set('id', id)
        return deleteUniformRelease(fd)
      }}
    />
  )
}
