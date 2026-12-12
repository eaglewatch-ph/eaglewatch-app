import type { StatusTone } from '@/components/admin/queue-page/tokens'

const STATUS_TONE: Record<string, StatusTone> = {
  // I. In process — amber attention-lite
  new_guard: 'pending',
  for_interview: 'pending',
  for_ojt: 'pending',
  // II. Active
  issued_assignment_order: 'info',
  on_duty: 'approved',
  borrowed: 'info', // on duty but on loan to a borrowing detachment
  // III.A On leave — temporarily out (amber)
  on_sick_leave: 'pending',
  on_emergency_leave: 'pending',
  on_vacation_leave: 'pending',
  on_maternity_leave: 'pending',
  on_paternity_leave: 'pending',
  on_201_completion_leave: 'pending',
  on_training_leave: 'pending',
  on_educational_leave: 'pending',
  // III.B Discipline
  under_investigation: 'flagged',
  suspended: 'flagged',
  awol_unverified: 'needs_review',
  awol_confirmed: 'flagged',
  awol_notice_sent: 'flagged',
  // III.C Misc parked — reserve/floating are awaiting-assignment (blue/green);
  // quarantine/lockdown/no_transportation are blocked-in-place (amber, same as leave)
  reserve: 'acknowledged',
  floating: 'info',
  quarantine: 'pending',
  on_lockdown: 'pending',
  no_transportation: 'pending',
  // IV. Separated
  dismissed: 'cancelled',
  backout: 'cancelled',
  resigned: 'cancelled',
  awol_permanent: 'flagged',
  deceased: 'cancelled',
}

export function statusTone(status: string): StatusTone {
  return STATUS_TONE[status] ?? 'cancelled'
}
