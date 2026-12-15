// lib/reports/account-not-linked.ts
//
// Detects the family of "no record found / not linked to your account" errors
// the report submit actions return when a signed-in Google account isn't linked
// to any guard/SA/supervisor employee row. Used to decide whether to render the
// self-serve "Link my account →" CTA (AccountNotLinkedNotice) instead of a
// plain error line. The strings vary slightly across ~12 actions, so match the
// stable "record (found for|linked to) your account" core.

export function isAccountNotLinkedError(message: string | null | undefined): boolean {
  if (!message) return false
  return /record (found for|linked to) your account/i.test(message)
}
