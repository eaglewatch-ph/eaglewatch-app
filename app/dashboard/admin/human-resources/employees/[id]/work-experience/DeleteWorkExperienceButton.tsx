// app/dashboard/admin/human-resources/employees/[id]/work-experience/DeleteWorkExperienceButton.tsx
'use client'

import { deleteWorkExperience } from './actions'
import ConfirmDeleteButton from '../_shared/ConfirmDeleteButton'

export default function DeleteWorkExperienceButton({ employeeId, id }: { employeeId: string; id: string }) {
  return (
    <ConfirmDeleteButton
      what="this work experience record"
      action={() => {
        const fd = new FormData(); fd.set('employee_id', employeeId); fd.set('id', id)
        return deleteWorkExperience(fd)
      }}
    />
  )
}
