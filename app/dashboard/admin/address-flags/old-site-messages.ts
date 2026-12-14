// The sentences the "use old site's value" action answers with, and the database-code mapping. Plain data, so a "use server" file does not export it and tests can read
// the exact words. A code is never shown: every refusal goes through oldSiteSentenceForCode.
export const OLD_SITE_STALE = "This guard's values changed since you opened the page. Refresh and try again."
export const OLD_SITE_SAVE_FAILED = 'Could not save. Please try again.'
export const OLD_SITE_ADDRESS_NOT_WRITABLE = "An address can't be changed from this list. Update it on the old site and it clears after the next import."

const SQL_MESSAGES: Record<string, string> = {
  stale_app: OLD_SITE_STALE,
  stale_old: OLD_SITE_STALE,
  not_listed: 'This difference is no longer on the list. Refresh the page.',
  not_found: 'This guard was not found. Refresh the page.',
  not_allowed: 'Only an admin can do this.',
  no_edit_right: 'Your access to Human Resources is read-only, so you cannot change a guard’s details.',
}

export function oldSiteSentenceForCode(code: string | undefined): string {
  return (code && SQL_MESSAGES[code]) || OLD_SITE_SAVE_FAILED
}
