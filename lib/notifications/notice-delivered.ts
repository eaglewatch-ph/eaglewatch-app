// lib/notifications/notice-delivered.ts
//
// The "was this notice delivered" rule a cursor- or stamp-advancing caller applies to a notifyAdmins / notifySupervisors result (#2208, #3196).
// Pure and structural (no server-only import), so a caller's test that mocks the notifier still gets the real rule.
//
//   in-app expected     -> delivered iff the in-app row was written (unchanged: retrying a send whose inbox row exists would duplicate it)
//   in-app not expected -> an EMAIL-ONLY (or disabled / nobody-to-notify) notice: delivered unless the email leg failed with nobody holding the
//                          email (`emailFailed`: a lookup failure, or every real send failed and the retry queue has no copy)

/** A notifyAdmins result, as far as delivery goes. */
export type AdminDeliveryFacts = { inAppExpected: boolean; inAppRowId: string | null; emailFailed?: boolean }
/** A notifySupervisors result, as far as delivery goes. */
export type SupervisorDeliveryFacts = { inAppExpected: boolean; inAppWritten: boolean; emailFailed?: boolean }

export const adminNoticeDelivered = (res: AdminDeliveryFacts): boolean => (res.inAppExpected ? !!res.inAppRowId : !res.emailFailed)

export const supervisorNoticeDelivered = (res: SupervisorDeliveryFacts): boolean => (res.inAppExpected ? res.inAppWritten : !res.emailFailed)


/** A cadence-HELD run of an email-only kind (#3196): another run holds the digest's email slot, and the restriction to in-app leaves this run no channel at all
 *  (`inAppExpected` false), so it delivered nothing. A held slot is a claim, not proof of delivery (the holder's send may still fail), so the run must skip
 *  WITHOUT advancing its cursor. Not for 'off' (the owner turned email off on purpose) and not for `inAppOnly`, an occurrence whose email was already accepted. */
export const heldWithoutChannel = (res: Pick<AdminDeliveryFacts, 'inAppExpected'>, gate: { send: boolean; reason?: string }, occ: { inAppOnly: boolean }): boolean =>
  !gate.send && gate.reason === 'held' && !occ.inAppOnly && !res.inAppExpected

/** Throw when an admin notice was not delivered, so a cursor-advancing cron fails the run (cursor untouched, retried next run). The message names
 *  which leg: an expected in-app row that was not written, or an email-only notice whose email nobody holds. */
export function assertAdminNoticeDelivered(res: AdminDeliveryFacts, label: string): void {
  if (adminNoticeDelivered(res)) return
  throw new Error(res.inAppExpected ? `${label}: in-app notification was not written` : `${label}: email notification was not delivered`)
}
