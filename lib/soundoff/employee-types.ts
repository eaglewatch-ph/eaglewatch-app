// lib/soundoff/employee-types.ts
// The employee_type values that file their own guard sound-offs. SAs cover guard duty at small detachments and
// Detachment Commanders / Assistant Detachment Commanders (employee_type 'supervisor') stand post, so all three count.
// Alphabetical on purpose: .order('employee_type', { ascending: true }) then prefers the guard row when one person
// has several rows (guard < sa < supervisor).
export const SOUNDOFF_EMPLOYEE_TYPES = ['guard', 'sa', 'supervisor'] as const
