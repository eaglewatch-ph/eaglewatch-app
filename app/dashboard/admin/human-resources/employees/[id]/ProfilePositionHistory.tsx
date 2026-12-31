'use client'

// The profile's position history, saved through the Human Resources actions.

import PositionHistoryList from '@/components/employees/PositionHistoryList'
import type { PersonHistory } from '@/lib/employees/position-history'
import { addSupervisorPeriod, correctSupervisorPeriods } from '../../supervisors/actions'

export default function ProfilePositionHistory({ employeeId, history, today, canEdit }: {
  employeeId: string
  history: PersonHistory
  today: string
  /** Edit right on Human Resources. */
  canEdit: boolean
}) {
  return (
    <PositionHistoryList history={history} today={today}
      edit={canEdit ? {
        correct: (edits) => correctSupervisorPeriods(employeeId, edits),
        add: (period) => addSupervisorPeriod(employeeId, period),
      } : undefined} />
  )
}
