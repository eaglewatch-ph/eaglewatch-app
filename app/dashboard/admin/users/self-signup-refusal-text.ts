// Why link_account_to_employee refused a login as 'self_signup' (the database marker has three arms, see 20270116150000):
//   1. Auth mailed it a confirmation and it still has a password (an email-and-password sign-up outside the app);
//   2. its email was changed through Auth self-service (email_change_sent_at set);
//   3. a non-email identity (Google) holds another address than the login's, or none (e.g. a renamed Google Workspace account).
// The refusal only says "self_signup", so the action reads the login and picks the sentence that is true for it. Fixed texts only (hard rule h14).

const GOOGLE_MISMATCH_TEXT =
  "This login's Google address no longer matches the address it was created with (for example, a renamed Google account), so the app can't confirm who holds it. Delete it, then have the employee sign in with Google again."
const EMAIL_CHANGED_TEXT =
  "This login's email address was changed outside the app, so the app can't confirm who holds it. Delete it, then have the employee sign in with Google or use a training invite."
export const SELF_SIGNUP_PASSWORD_TEXT =
  'This login was created with an email and password outside the app, so someone else may know its password. Delete it, then have the employee sign in with Google or use a training invite.'
const UNKNOWN_ARM_TEXT =
  "This login can't be linked safely: someone other than the employee may hold it. Delete it, then have the employee sign in with Google or use a training invite."

/** The parts of an Auth user (auth.admin.getUserById) the three arms read. */
export type LoginFacts = {
  email?: string | null
  confirmation_sent_at?: string | null
  email_change_sent_at?: string | null
  identities?: Array<{ provider?: string | null; identity_data?: Record<string, unknown> | null }> | null
}

const norm = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : null)

/** The sentence for a login refused as 'self_signup'; null facts (the lookup failed or found nothing) get the general one. */
export function selfSignupRefusalText(login: LoginFacts | null | undefined): string {
  if (!login) return UNKNOWN_ARM_TEXT
  const email = norm(login.email)
  const googleMismatch = (login.identities ?? []).some(
    (i) => i.provider && i.provider !== 'email' && norm(i.identity_data?.email) !== email,
  )
  // An email change comes first: a Google user who changed the login email through Auth keeps the Google identity on the OLD address, so both
  // checks match, and the address that changed is the login's, not Google's (20270116150000).
  if (login.email_change_sent_at) return EMAIL_CHANGED_TEXT
  if (googleMismatch) return GOOGLE_MISMATCH_TEXT
  if (login.confirmation_sent_at) return SELF_SIGNUP_PASSWORD_TEXT
  return UNKNOWN_ARM_TEXT
}
