// Who may use the staging site. Pure (edge-safe). The list is the deploy's STAGING_ALLOWED_EMAILS; the refresh tooling
// writes the same list to the staging database (PR B), so a user the gate lets in is also one the database lets sign up.
import { isStaging, type StagingEnv } from './flag'

export type StagingAccess = 'not-staging' | 'allowed' | 'denied' | 'anonymous'

/** Comma or newline separated, trimmed, lowercased, empties dropped. */
export function parseAllowlist(raw?: string | null): Set<string> {
  return new Set((raw ?? '').split(/[,\n\r]+/).map((e) => e.trim().toLowerCase()).filter(Boolean))
}

/**
 * `user` is the verified JWT claims user (id/email), or null with no session. A signed-in user with no email claim is
 * denied: there is nothing to match against the list.
 */
export function stagingAccessDecision(
  user: { email: string | null } | null,
  env: StagingEnv = process.env,
): StagingAccess {
  if (!isStaging(env)) return 'not-staging'
  if (!user) return 'anonymous'
  const email = user.email?.trim().toLowerCase()
  if (!email) return 'denied'
  return parseAllowlist(env.STAGING_ALLOWED_EMAILS).has(email) ? 'allowed' : 'denied'
}
