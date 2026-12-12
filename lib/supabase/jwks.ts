// Static JSON Web Key Set for LOCAL Supabase JWT verification.
//
// This is the project's PUBLIC ES256 signing key — safe to commit: it can only
// VERIFY signatures, never mint them. Snapshotted 2026-08-05 from
// https://rpsofnajoxtapqclvfyp.supabase.co/auth/v1/.well-known/jwks.json
//
// Passing it to `supabase.auth.getClaims(undefined, { jwks: SUPABASE_JWKS })`
// makes JWT verification fully local (WebCrypto) — no JWKS fetch even on a
// cold serverless isolate, and no dependency on the Supabase Auth service for
// routine request authentication (the Aug 5 incident: /auth/v1/user calls took
// 2.3s–12min and every page 504'd at Vercel's 25s cap).
//
// Key rotation: if the signing key is rotated in the Supabase dashboard, new
// tokens carry a kid that misses this set and auth-js transparently falls back
// to fetching the live JWKS endpoint — nothing breaks. Refresh this snapshot
// afterwards to restore the zero-network fast path.
// The Supabase project the static key set below belongs to (the live one; the ref is public, it ships in every
// browser bundle). Staging code compares its own ref against it so a crossed config fails closed
// (lib/staging/flag.ts), and `verificationJwks()` (lib/staging/verification-jwks.ts) never hands this key set to a
// staging deploy.
export const SUPABASE_JWKS_REF = 'rpsofnajoxtapqclvfyp'

export const SUPABASE_JWKS = {
  keys: [
    {
      kty: 'EC' as const,
      alg: 'ES256',
      crv: 'P-256',
      ext: true,
      key_ops: ['verify'],
      kid: '7961917b-e82f-4465-91ef-8b20fcb51fdd',
      use: 'sig',
      x: 'xJI8tUE--Foy9rJ-t2vvGGFQEQW7Kfn58QVea9bBwmo',
      y: 'mbNFmf9SfhZVV_u_aSJCdTOlujci9PDg2hGoGi2tCtI',
    },
  ],
}
