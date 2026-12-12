// Pure classification for the mint-on-click landing route
// (/auth/training-invite). Kept out of the route so it can be unit-tested.

export type InviteLandingState = 'valid' | 'expired' | 'consumed' | 'invalid'

export function classifyInvite(
  invite: { consumed_at: string | null; expires_at: string } | null | undefined,
  nowMs: number,
): InviteLandingState {
  if (!invite) return 'invalid'
  if (invite.consumed_at) return 'consumed'
  if (new Date(invite.expires_at).getTime() < nowMs) return 'expired'
  return 'valid'
}

// The auth admin calls mintInviteLink needs (a structural slice of the service-role client, so this file stays importable in tests).
type InviteAuthAdmin = {
  auth: {
    admin: {
      createUser(attrs: { email: string; email_confirm: boolean; app_metadata: { training_invite_id: string } }): PromiseLike<{ error: { message: string } | null }>
      generateLink(params: { type: 'magiclink'; email: string }): PromiseLike<{
        data: { properties?: unknown } | null
        error: unknown
      }>
    }
  }
  // public.auth_login_is_self_signup(p_email): the Auth admin API does not expose a password, so the database answers it.
  rpc(fn: 'auth_login_is_self_signup', args: { p_email: string }): PromiseLike<{ data: unknown; error: unknown }>
}

export type InviteLinkProperties = { hashed_token?: string; email_otp?: string }

/** What the invite answers when the address already has a self sign-up (#2580 R4-B1, R4-F1). Fixed text: the sign-in code page shows it too. */
export const INVITE_ACCOUNT_EXISTS_TEXT = 'An account with this email already exists. Ask an admin to sort it out before using this invite.'

/**
 * Creates the invite's login on first engagement (confirmed: the invite proves the address) and mints a fresh magic link for it.
 * An EXISTING login that is a SELF sign-up (Auth sent it a confirmation mail, the app never does, and it still has a password) was
 * made by someone else's sign-up on this address. The invite REFUSES it, confirmed or not, before it mints any sign-in link (owner
 * decision 2026-11-24): replacing the password cannot dispossess a holder of a live session, and a password write racing the
 * replacement could put theirs back. An admin deletes or sorts out that login first. A Google takeover (password cleared) and an
 * app-created login (never mailed) are not self sign-ups. A failed check refuses too (fails closed).
 *
 * The invite id rides on createUser as app_metadata.training_invite_id: the database re-checks that invite (live, unconsumed, sent to this
 * address) in the same transaction as the account creation (Auth writes it to auth.users in a second statement) and rolls the whole createUser back when it was revoked meanwhile (#2983, guard_training_invite_user_insert).
 * That refusal is just another createUser error here: a generic { ok: false } (never account_exists), and its text is never shown.
 */
export async function mintInviteLink(
  admin: InviteAuthAdmin,
  email: string,
  inviteId: string,
): Promise<{ ok: true; properties: InviteLinkProperties } | { ok: false; reason?: 'account_exists' }> {
  const created = await admin.auth.admin.createUser({ email, email_confirm: true, app_metadata: { training_invite_id: inviteId } })
  if (created.error) {
    if (!/already.*regist|already.*exist/i.test(created.error.message)) return { ok: false }
    const check = await admin.rpc('auth_login_is_self_signup', { p_email: email })
    if (check.error || typeof check.data !== 'boolean') return { ok: false }
    if (check.data) return { ok: false, reason: 'account_exists' }
  }

  const link = await admin.auth.admin.generateLink({ type: 'magiclink', email })
  if (link.error || !link.data) return { ok: false }
  return { ok: true, properties: (link.data.properties ?? {}) as InviteLinkProperties }
}
