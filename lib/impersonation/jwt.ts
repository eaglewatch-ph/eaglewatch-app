// Forges a Supabase-compatible access token for a target user. Signed with
// the project's JWT secret using HS256 — the same algorithm Supabase Auth
// uses, so PostgREST/RLS accept it transparently.
//
// Used only for the Super Admin "view as user" feature. Lifetime is capped
// at 1 hour so the impersonation can't silently extend via refresh tokens
// (we deliberately omit the refresh token from the swap).
import { SignJWT } from 'jose'

const ONE_HOUR = 60 * 60

export interface ForgeJwtArgs {
  userId: string
  email: string
  // 'authenticated' is the standard Supabase role for signed-in users.
  // RLS policies that key off auth.uid() / auth.jwt() rely on it.
  role?: 'authenticated'
  // The super admin who is impersonating. Signed into the token as the `ew_impersonator` claim so the employees edit-history
  // trigger can record "X (signed in as X by Y)" (#2746); a client cannot add it, the token is signed server-side.
  impersonatorId?: string
}

export async function signSupabaseJwt(args: ForgeJwtArgs): Promise<{ accessToken: string; expiresAt: number }> {
  const secret = process.env.SUPABASE_JWT_SECRET
  if (!secret) throw new Error('SUPABASE_JWT_SECRET is not set')

  const now = Math.floor(Date.now() / 1000)
  const exp = now + ONE_HOUR

  // Note: we deliberately omit `session_id`. When present, gotrue validates
  // it against auth.sessions and rejects the JWT with `session_not_found`.
  // Without it, gotrue treats the JWT as valid for the user — exactly what
  // we want for ephemeral impersonation that doesn't need a persisted
  // refresh chain.
  const accessToken = await new SignJWT({
    aud: 'authenticated',
    role: args.role ?? 'authenticated',
    sub: args.userId,
    email: args.email,
    phone: '',
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: {},
    aal: 'aal1',
    amr: [{ method: 'password', timestamp: now }],
    is_anonymous: false,
    ...(args.impersonatorId ? { ew_impersonator: args.impersonatorId } : {}),
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt(now)
    .setExpirationTime(exp)
    .sign(new TextEncoder().encode(secret))

  return { accessToken, expiresAt: exp }
}
