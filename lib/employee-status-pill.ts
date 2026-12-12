// Client-safe label + colour for an employees.status value, for the small
// status pill shown in the EmployeePicker results / selected chip. Keeps the
// picker readable when several same-named guards appear (e.g. reapplied
// employees) — you can tell on_duty from resigned at a glance.

const LABELS: Record<string, string> = {
  on_duty: 'On Duty',
  reserve: 'Reserve',
  new_guard: 'New Guard',
  for_interview: 'For Interview',
  for_ojt: 'For OJT',
  on_sick_leave: 'Sick Leave',
  on_vacation_leave: 'Vacation Leave',
  on_emergency_leave: 'Emergency Leave',
  on_maternity_leave: 'Maternity Leave',
  on_paternity_leave: 'Paternity Leave',
  on_training_leave: 'Training Leave',
  on_educational_leave: 'Educational Leave',
  on_201_completion_leave: '201 Completion Leave',
  awol_unverified: 'AWOL (Unverified)',
  awol_notice_sent: 'AWOL (Notice Sent)',
  awol_confirmed: 'AWOL (Verified)',
  awol_permanent: 'AWOL (Permanent)',
  suspended: 'Suspended',
  under_investigation: 'Under Investigation',
  borrowed: 'On Duty (Borrowed)',
  resigned: 'Resigned',
  dismissed: 'Dismissed',
  backout: 'Back-out',
  deceased: 'Deceased',
}

// Colour buckets — Tailwind utility strings.
const ACTIVE = 'bg-emerald-50 text-emerald-700 border-emerald-200'
const LEAVE = 'bg-amber-50 text-amber-700 border-amber-200'
const ALERT = 'bg-rose-50 text-rose-700 border-rose-200'
const TERMINAL = 'bg-slate-100 text-slate-500 border-slate-200'

function toneFor(status: string): string {
  if (status === 'on_duty' || status === 'reserve' || status === 'new_guard' || status === 'for_interview' || status === 'for_ojt' || status === 'borrowed') return ACTIVE
  if (status.endsWith('_leave')) return LEAVE
  if (status.startsWith('awol') || status === 'suspended' || status === 'under_investigation') return ALERT
  if (status === 'resigned' || status === 'dismissed' || status === 'backout' || status === 'deceased') return TERMINAL
  return TERMINAL
}

function humanize(status: string): string {
  return status.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

export function employeeStatusPill(status: string | null | undefined): { label: string; className: string } | null {
  if (!status) return null
  return { label: LABELS[status] ?? humanize(status), className: toneFor(status) }
}
