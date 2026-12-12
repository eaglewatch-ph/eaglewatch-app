// The staging "maintenance" flag, read by the staging gate (middleware.ts). Edge-safe.
//
// CONTRACT with the refresh tooling (PR B creates the database side; the app only reads):
//   POST ${NEXT_PUBLIC_SUPABASE_URL}/rest/v1/rpc/staging_maintenance_on
//   headers: apikey + Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY>   (server-side only; never sent to a browser)
//   body:    {}
// Only a 200 whose JSON body is exactly `false` means "not in maintenance". Anything else (true, any other status, a
// network error, a timeout of ~2 s, a missing key, a body that is not JSON `false`) means maintenance ON: fail closed,
// because the flag is what keeps people out of a half-restored database. Only the CLOSED answer (maintenance ON, including every
// fail-closed one) is cached per isolate for 10 s; the open answer is read on every request, so a request never gets through on
// a stale "open" after the flag is set.
// A request that passed the gate before the flag was set can still be running: the refresh script (PR B) waits
// MAINTENANCE_DRAIN_MS after setting the flag, before it restores anything.
// Read ONLY under staging: off staging this makes no request at all.
import { isStaging, type StagingEnv } from './flag'

const TIMEOUT_MS = 2000
const CACHE_MS = 10_000

/**
 * How long PR B waits after setting the flag before it restores anything: the longest a handler may run (largest `maxDuration`
 * in app/: 300 s) + a request admitted just before the flag was set spent up to this gate's flag read (2 s), the auth read (up
 * to 5 s) and the session revoke (5 s) before its handler even started, + a cold-start allowance (~40 s) = 352 s, rounded up.
 */
export const MAINTENANCE_DRAIN_MS = 360_000

let cached: { at: number; value: Promise<boolean> } | null = null

/** Test seam: forget the cached answer. */
export function resetStagingMaintenanceCache(): void {
  cached = null
}

async function readFlag(env: StagingEnv): Promise<boolean> {
  const base = env.NEXT_PUBLIC_SUPABASE_URL
  const key = env.SUPABASE_SERVICE_ROLE_KEY
  if (!base || !key) return true
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await globalThis.fetch(`${base.replace(/\/+$/, '')}/rest/v1/rpc/staging_maintenance_on`, {
      method: 'POST',
      headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: '{}',
      signal: controller.signal,
      cache: 'no-store',
    })
    if (res.status !== 200) return true
    const body: unknown = await res.json()
    return body !== false
  } catch {
    return true
  } finally {
    clearTimeout(timer)
  }
}

/** True when staging is being refreshed (or the flag cannot be read). False off staging, with no request. */
export function stagingMaintenanceOn(env: StagingEnv = process.env): Promise<boolean> {
  if (!isStaging(env)) return Promise.resolve(false)
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.value
  const value = readFlag(env)
  // Cache only "ON": never an "open" answer (see the header).
  void value.then((on) => { if (on) cached = { at: Date.now(), value: Promise.resolve(true) } })
  return value
}
