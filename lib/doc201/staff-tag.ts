// lib/doc201/staff-tag.ts
//
// Role tag for the 201 chase lists. Those lists deliberately cover supervisors,
// SAs and office staff as well as guards (#1762), so a non-guard needs a small
// marker beside the name or they read as a guard. Guards (and unknown / null
// types) carry no tag: the tag marks the exception.

/** Short label for a non-guard `employees.employee_type`; null = no tag. */
export function staffTagLabel(employeeType: string | null | undefined): string | null {
  switch (employeeType) {
    case 'supervisor': return 'Supervisor'
    case 'sa': return 'SA'
    case 'office': return 'Office'
    default: return null
  }
}

/** Value for the Excel "Role" column: filterable, so guards say "Guard". */
export function staffRoleColumnValue(employeeType: string | null | undefined): string {
  return staffTagLabel(employeeType) ?? 'Guard'
}
