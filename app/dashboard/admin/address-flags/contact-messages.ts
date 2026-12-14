// The sentences the contact-number action answers with, and the database-code mapping. Plain data, so a "use server" file does not export it and tests can read
// the exact words. A code is never shown: every refusal goes through contactSentenceForCode.
export const CONTACT_STALE = "This guard's numbers changed since you opened the page. Refresh and try again."
export const CONTACT_SAVE_FAILED = 'Could not save. Please try again.'

const SQL_MESSAGES: Record<string, string> = {
  stale_app: CONTACT_STALE,
  stale_old: CONTACT_STALE,
  not_listed: 'This guard is no longer on the list. Refresh the page.',
  not_found: 'This guard was not found. Refresh the page.',
  not_allowed: 'Only an admin can do this.',
  no_edit_right: 'Your access to Human Resources is read-only, so you cannot change a contact number.',
}

export function contactSentenceForCode(code: string | undefined): string {
  return (code && SQL_MESSAGES[code]) || CONTACT_SAVE_FAILED
}
