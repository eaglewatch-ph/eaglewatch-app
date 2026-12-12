// The token and its 14-day expiry are generated in the database (public.dmc_issue_sign_token); this file only judges a stored row.
export function isTokenUsable(
  row: { expires_at: string; revoked_at: string | null },
  now: Date,
): boolean {
  if (row.revoked_at) return false
  return new Date(row.expires_at) > now
}
