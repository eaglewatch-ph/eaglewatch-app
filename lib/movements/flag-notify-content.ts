// lib/movements/flag-notify-content.ts
//
// Pure message builders for the movement-flagged supervisor notice (the
// supervisor_notifications copy of the flag — the personal `notifications`
// row is invisible inside the supervisors-portal). Peer to
// awol-notify-content.ts; unit-tested without a DB. Copy mirrors the
// personal render in lib/notifications/render-personal.ts (movement_flagged
// case) but adds the movement label + guard code, since the supervisor
// inbox stores title/body rather than deriving them at read time.

export const FLAG_SUPERVISOR_TITLE = '⚠ Movement you filed was flagged'

export function buildFlagSupervisorBody(input: {
  actorName: string | null
  guardName: string | null
  guardCode: string | null
  movementLabel: string
  reason: string | null
}): string {
  const who = input.actorName ?? 'An admin'
  const guard = input.guardName ?? '(unnamed guard)'
  const code = input.guardCode ? ` (${input.guardCode})` : ''
  const head = `${who} flagged the ${input.movementLabel} movement you filed for ${guard}${code}.`
  return input.reason ? `${head} Reason: ${input.reason}` : `${head} Review needed.`
}
