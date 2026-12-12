// Which JWKS verifies a session JWT. Lives beside the flag (not in lib/supabase/jwks.ts) so that file stays a leaf:
// lib/staging/flag.ts imports its ref constant, and an import back would be a cycle.
import { SUPABASE_JWKS } from '@/lib/supabase/jwks'
import { isStaging, type StagingEnv } from './flag'

/** Under staging `undefined`: auth-js then fetches the staging project's own JWKS, so a token issued by the live
 *  project (whose public key the static set holds) never verifies on staging. Everywhere else the static set. */
export function verificationJwks(env: StagingEnv = process.env): typeof SUPABASE_JWKS | undefined {
  return isStaging(env) ? undefined : SUPABASE_JWKS
}
