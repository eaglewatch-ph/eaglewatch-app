// Kept apart from session.ts (server-only) so the Sentry configs can import the
// names without pulling in request code.
/** The applicant's phone: opens that phone's own place in line. */
export const APPLY_COOKIE = 'ewi_apply'
/** The TV in the HR room: holds the screen key HR typed once. */
export const SCREEN_COOKIE = 'ewi_apply_screen'
