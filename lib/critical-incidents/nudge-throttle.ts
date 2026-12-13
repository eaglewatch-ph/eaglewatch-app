// Pure throttle for the Critical Incidents "Nudge owner" action. Own module (no 'use server', no server deps) so it is unit-testable and
// importable from the client chip. The cooldown maths and the relative label are the Discipline Cases ones, reused rather than copied.
export { canNudge, formatNudgedAgo } from '@/app/dashboard/admin/discipline-cases/lib/nudge-throttle'

/** Minimum hours between nudges for the same incident (Discipline Cases and the Out-Guards tracker use 12 h too). */
export const CI_NUDGE_THROTTLE_HOURS = 12
