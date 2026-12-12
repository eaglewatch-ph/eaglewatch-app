// lib/doc201/licence-duty.ts
//
// The "Expired — should be off duty" marker (spec §5.7): an on-duty guard whose security licence has lapsed. Display only. A renewal in
// review does NOT turn it off (the guard cannot continue duty until HR approves), so the input deliberately has no such field. A licence
// expiring TODAY is still valid (expired = strictly before today, PHT), as in the calendar. Shared by the admin / supervisor lists and the
// profile banners.
import { EMPLOYEE_ON_DUTY_COUNTED_STATUSES } from '@/lib/employee-statuses'

export function shouldBeOffDuty(r: { status: string; licenceExpiryDate: string | null; today: string }): boolean {
  if (!r.licenceExpiryDate || r.licenceExpiryDate >= r.today) return false
  return (EMPLOYEE_ON_DUTY_COUNTED_STATUSES as readonly string[]).includes(r.status)
}
