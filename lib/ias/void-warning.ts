// lib/ias/void-warning.ts — pure: the "voiding doesn't undo the enacted penalty" warning for an IAS.
// Computed from the IAS row's OWN penalty fields (no external link). Returns null when the slip
// carried no enacted action, so the Void dialog only warns when there's a real consequence.

function fmtDate(d: string | null): string {
  if (!d) return ''
  const dt = new Date(`${d.slice(0, 10)}T12:00:00Z`) // date-only col → noon UTC keeps the calendar day stable in PHT
  if (isNaN(dt.getTime())) return d
  return dt.toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric' })
}

function joinClauses(parts: string[]): string {
  if (parts.length === 1) return parts[0]
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`
  return `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`
}

export function buildIasVoidWarning(rec: {
  penalty_days: number | null
  suspension_no_days: number | null
  suspension_duration: string | null
  rtb_date: string | null
  action_taken: string | null
}): string | null {
  const parts: string[] = []
  if (rec.suspension_no_days && rec.suspension_no_days > 0) {
    parts.push(`a ${rec.suspension_no_days}-day suspension`)
  } else if (rec.suspension_duration && rec.suspension_duration.trim()) {
    parts.push(`a suspension (${rec.suspension_duration.trim()})`)
  }
  if (rec.penalty_days && rec.penalty_days > 0) parts.push(`a ${rec.penalty_days}-day penalty`)
  if (rec.rtb_date) parts.push(`a return-to-duty date of ${fmtDate(rec.rtb_date)}`)
  if (parts.length === 0 && rec.action_taken && rec.action_taken.trim()) parts.push('a recorded action')
  if (parts.length === 0) return null
  return `This IAS recorded ${joinClauses(parts)}. Voiding cancels the slip but does not change the guard’s employment status or any penalty already enacted — review those separately.`
}
