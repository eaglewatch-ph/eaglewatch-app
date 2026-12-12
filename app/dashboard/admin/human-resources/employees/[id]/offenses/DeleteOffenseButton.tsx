'use client'

import { deleteEmployeeOffense } from './actions'
import ConfirmDeleteButton from '../_shared/ConfirmDeleteButton'

export default function DeleteOffenseButton({
  employeeId,
  id,
}: {
  employeeId: string
  id: string
}) {
  return (
    <ConfirmDeleteButton
      what="this offense record"
      action={() => {
        const fd = new FormData(); fd.set('employee_id', employeeId); fd.set('id', id)
        return deleteEmployeeOffense(fd)
      }}
    />
  )
}
