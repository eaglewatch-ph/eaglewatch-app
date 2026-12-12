// e2e/fixtures/global-setup.ts
//
// Generates authenticated storage states before the suite runs:
//   - e2e/.auth/admin.json       (the test admin user)
//   - e2e/.auth/supervisor.json  (the test supervisor user)
//   - e2e/.auth/sa.json          (optional: a Security Assistant user, for store-groups.spec.ts)
//   - e2e/.auth/guard.json       (optional: the training-gate guard, for training-gate.spec.ts)
//   - e2e/.auth/access-guard.json (optional: the accessibility-form guard, for accessibility-guard-city.spec.ts)
//   - e2e/.auth/offline-guard-a.json, offline-guard-b.json (optional: the two guards of e2e/offline/*.spec.ts, which skip
//                                 themselves when a state is empty; see e2e/offline/helpers.ts useGuard)
//   - e2e/.auth/palette-sa.json  (the second SA of sa-palette.spec.ts, which owns its own detachments; always seeded by
//                                 test-env.sh + seed-db.mjs, written empty here if sign-in fails and the spec then fails)
//
// These are consumed via `playwright.config.ts` (`use.storageState` for the
// default admin state) and per-test `test.use({ storageState })` for the
// supervisor-scoped specs.
//
// Auth approach (local Supabase):
//
// The app's `/auth/callback` only handles the PKCE `?code` flow
// (`exchangeCodeForSession`) — it needs a code *verifier* that lives in a
// cookie set at `signInWithOtp` time. A magic link minted out-of-band via
// the admin API has no matching verifier, so driving the callback fails.
//
// Instead we sign the seeded fixture users in directly with
// `signInWithPassword` (the seed gives them a known password — fine for a
// throwaway local DB), then let `@supabase/ssr`'s `createServerClient`
// serialize the session into the exact `sb-<ref>-auth-token` cookie chunks
// it expects. We capture those cookies via a `setAll`-collecting adapter and
// write them into a Playwright storage state. No reverse-engineering of the
// cookie format, no PKCE round-trip.
//
// Required env vars (if any are missing we write empty storage states and
// let tests fail predictably by redirecting to /login):
//   - NEXT_PUBLIC_SUPABASE_URL
//   - NEXT_PUBLIC_SUPABASE_ANON_KEY
//   - E2E_TEST_ADMIN_EMAIL
//   - E2E_TEST_PASSWORD            (shared by both fixture users)
//   - E2E_TEST_SUPERVISOR_EMAIL    (optional — supervisor state skipped if absent)
//   - E2E_TEST_SA_EMAIL            (optional — sa.json written empty if absent or if its sign-in
//                                   fails; the SA arm of store-groups.spec.ts then skips itself)
//   - E2E_TEST_GUARD_EMAIL         (optional — guard.json written empty if absent or if its sign-in
//                                   fails; training-gate.spec.ts then skips itself)
//   - E2E_TEST_ACCESS_GUARD_EMAIL  (optional — access-guard.json, same tolerance;
//                                   accessibility-guard-city.spec.ts then skips itself)
//
// A tolerated failure is a WARN, not a pass: the specs that depend on these states skip, so an acceptance run must
// see each "[e2e] auth storage state saved to .auth/<name>.json" line and zero skips in those specs.
//   - E2E_TEST_OFFLINE_GUARD_A_EMAIL / _B_EMAIL (optional — offline-guard-a.json / offline-guard-b.json, same tolerance;
//                                   the e2e/offline specs then skip themselves)
//   - E2E_TEST_PALETTE_SA_EMAIL    (always set by test-env.sh — palette-sa.json is written empty if it is absent or
//                                   if its sign-in fails; sa-palette.spec.ts then FAILS with a "re-run seed-db.mjs" message)

import { createServerClient } from '@supabase/ssr'
import { createClient } from '@supabase/supabase-js'
import path from 'path'
import fs from 'fs/promises'
import { spawnSync } from 'child_process'
import { CHECK_TIMEOUT_MS, describeCheckOutcome, shouldCheckE2eCiStack } from '../../scripts/lib/e2e-ci-stack-check.mjs'

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL
const ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
const PASSWORD = process.env.E2E_TEST_PASSWORD
const ADMIN_EMAIL = process.env.E2E_TEST_ADMIN_EMAIL
const SUPERVISOR_EMAIL = process.env.E2E_TEST_SUPERVISOR_EMAIL
const GUARD_EMAIL = process.env.E2E_TEST_GUARD_EMAIL
const SA_EMAIL = process.env.E2E_TEST_SA_EMAIL
const ACCESS_GUARD_EMAIL = process.env.E2E_TEST_ACCESS_GUARD_EMAIL
const PALETTE_SA_EMAIL = process.env.E2E_TEST_PALETTE_SA_EMAIL
const OFFLINE_GUARD_A_EMAIL = process.env.E2E_TEST_OFFLINE_GUARD_A_EMAIL
const OFFLINE_GUARD_B_EMAIL = process.env.E2E_TEST_OFFLINE_GUARD_B_EMAIL

const AUTH_DIR = path.join(__dirname, '..', '.auth')

// The app is served from this origin; the auth cookies must be scoped to it.
const APP_HOST = 'localhost'

type PwCookie = {
  name: string
  value: string
  domain: string
  path: string
  expires: number
  httpOnly: boolean
  secure: boolean
  sameSite: 'Lax' | 'Strict' | 'None'
}

export type StorageState = { cookies: PwCookie[]; origins: [] }

async function emptyState(file: string): Promise<void> {
  await fs.mkdir(AUTH_DIR, { recursive: true })
  await fs.writeFile(file, JSON.stringify({ cookies: [], origins: [] }))
}

// Sign `email` in with the shared password and serialize the resulting
// session into a Playwright storage state via @supabase/ssr's cookie writer.
export async function buildStorageState(email: string): Promise<StorageState> {
  // 1. Sign in with a plain supabase-js client to obtain the session tokens.
  const signinClient = createClient(SUPABASE_URL!, ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const { data: signin, error: signinErr } = await signinClient.auth.signInWithPassword({
    email,
    password: PASSWORD!,
  })
  if (signinErr || !signin.session) {
    throw new Error(`[e2e] sign-in failed for ${email}: ${signinErr?.message ?? 'no session'}`)
  }

  // 2. Hand the session to an SSR client whose cookie adapter just *collects*
  //    whatever cookies the library decides to write. setSession triggers the
  //    write, giving us the canonical sb-<ref>-auth-token chunks.
  const collected: { name: string; value: string }[] = []
  const ssr = createServerClient(SUPABASE_URL!, ANON_KEY!, {
    cookies: {
      getAll: () => collected.map(({ name, value }) => ({ name, value })),
      setAll: (toSet) => {
        for (const { name, value } of toSet) {
          const existing = collected.find((c) => c.name === name)
          if (existing) existing.value = value
          else collected.push({ name, value })
        }
      },
    },
  })
  await ssr.auth.setSession({
    access_token: signin.session.access_token,
    refresh_token: signin.session.refresh_token,
  })

  if (collected.length === 0) {
    throw new Error(`[e2e] no auth cookies were written for ${email}`)
  }

  const expires = Math.floor(Date.now() / 1000) + 60 * 60 * 24 // 24h
  return {
    cookies: collected.map(({ name, value }) => ({
      name,
      value,
      domain: APP_HOST,
      path: '/',
      expires,
      httpOnly: false,
      secure: false,
      sameSite: 'Lax' as const,
    })),
    origins: [],
  }
}

// Write AUTH_DIR/<name> for `email`: the signed-in state, or an EMPTY one when the var is unset or the sign-in fails.
async function optionalState(name: string, email: string | undefined, user: string): Promise<void> {
  const file = path.join(AUTH_DIR, name)
  if (!email) {
    await emptyState(file)
    return
  }
  try {
    const state = await buildStorageState(email)
    await fs.writeFile(file, JSON.stringify(state, null, 2))
    // eslint-disable-next-line no-console
    console.log(`[e2e] auth storage state saved to .auth/${name}`)
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[e2e] ${email} sign-in failed — writing an empty ${name} (${user} will skip; re-run seed-db.mjs to create the user): ${err instanceof Error ? err.message : String(err)}`)
    await emptyState(file)
  }
}

// Local runs against the shared e2e-ci stack: warn (never fail) when it is behind main. The long-lived stack keeps its old
// schema and data, so a missed catch-up shows up as confusing spec failures. Bounded by CHECK_TIMEOUT_MS; opt out with
// E2E_SKIP_STACK_CHECK=1. The decisions live in scripts/lib/e2e-ci-stack-check.mjs (unit-tested).
function warnIfE2eCiStackBehind(): void {
  if (!shouldCheckE2eCiStack({ env: process.env, supabaseUrl: SUPABASE_URL })) return
  const root = path.join(__dirname, '..', '..')
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'e2e-ci-catch-up.mjs'), '--check'], {
    cwd: root,
    encoding: 'utf8',
    timeout: CHECK_TIMEOUT_MS,
  })
  const outcome = describeCheckOutcome(result)
  // eslint-disable-next-line no-console
  if (outcome) console.warn(outcome.text)
}

export default async function globalSetup(): Promise<void> {
  warnIfE2eCiStackBehind()
  const adminFile = path.join(AUTH_DIR, 'admin.json')
  const supervisorFile = path.join(AUTH_DIR, 'supervisor.json')

  if (!SUPABASE_URL || !ANON_KEY || !PASSWORD || !ADMIN_EMAIL) {
    // eslint-disable-next-line no-console
    console.warn(
      '[e2e] Missing env (NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY, E2E_TEST_PASSWORD, E2E_TEST_ADMIN_EMAIL) — skipping auth wiring. Tests will redirect to /login.',
    )
    await emptyState(adminFile)
    await emptyState(supervisorFile)
    await emptyState(path.join(AUTH_DIR, 'guard.json'))
    await emptyState(path.join(AUTH_DIR, 'access-guard.json'))
    await emptyState(path.join(AUTH_DIR, 'sa.json'))
    await emptyState(path.join(AUTH_DIR, 'palette-sa.json'))
    await emptyState(path.join(AUTH_DIR, 'offline-guard-a.json'))
    await emptyState(path.join(AUTH_DIR, 'offline-guard-b.json'))
    return
  }

  await fs.mkdir(AUTH_DIR, { recursive: true })

  const adminState = await buildStorageState(ADMIN_EMAIL)
  await fs.writeFile(adminFile, JSON.stringify(adminState, null, 2))
  // eslint-disable-next-line no-console
  console.log('[e2e] auth storage state saved to .auth/admin.json')

  if (SUPERVISOR_EMAIL) {
    const supState = await buildStorageState(SUPERVISOR_EMAIL)
    await fs.writeFile(supervisorFile, JSON.stringify(supState, null, 2))
    // eslint-disable-next-line no-console
    console.log('[e2e] auth storage state saved to .auth/supervisor.json')
  } else {
    await emptyState(supervisorFile)
  }

  const saFile = path.join(AUTH_DIR, 'sa.json')
  if (SA_EMAIL) {
    // Tolerant on purpose: test-env.sh always exports E2E_TEST_SA_EMAIL, but a DB seeded before the SA user existed
    // has no such account. A failed sign-in here must not kill every e2e run; the SA arm of store-groups.spec.ts
    // skips itself when sa.json holds no cookies.
    try {
      const saState = await buildStorageState(SA_EMAIL)
      await fs.writeFile(saFile, JSON.stringify(saState, null, 2))
      // eslint-disable-next-line no-console
      console.log('[e2e] auth storage state saved to .auth/sa.json')
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[e2e] SA sign-in failed — writing an empty sa.json (the SA arm of store-groups.spec.ts will skip; re-run seed-db.mjs to create the SA user): ${err instanceof Error ? err.message : String(err)}`)
      await emptyState(saFile)
    }
  } else {
    await emptyState(saFile)
  }

  // Same tolerance as the SA above: a DB seeded before the palette SA existed has no such account, and that must not kill
  // the run here (setup stays tolerant); sa-palette.spec.ts then fails with a clear message when palette-sa.json holds no cookies.
  const paletteSaFile = path.join(AUTH_DIR, 'palette-sa.json')
  if (PALETTE_SA_EMAIL) {
    try {
      const paletteState = await buildStorageState(PALETTE_SA_EMAIL)
      await fs.writeFile(paletteSaFile, JSON.stringify(paletteState, null, 2))
      // eslint-disable-next-line no-console
      console.log('[e2e] auth storage state saved to .auth/palette-sa.json')
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[e2e] palette SA sign-in failed — writing an empty palette-sa.json (sa-palette.spec.ts will fail with a clear message; re-run seed-db.mjs to create the palette SA user): ${err instanceof Error ? err.message : String(err)}`)
      await emptyState(paletteSaFile)
    }
  } else {
    await emptyState(paletteSaFile)
  }

  // Optional guard states. Tolerant like the SA one: a DB seeded before the guard users existed has no such account, and a
  // failed sign-in must not kill every e2e run. The specs using these states skip themselves on an empty file.
  await optionalState('guard.json', GUARD_EMAIL, 'training-gate.spec.ts')
  await optionalState('access-guard.json', ACCESS_GUARD_EMAIL, 'accessibility-guard-city.spec.ts')
  await optionalState('offline-guard-a.json', OFFLINE_GUARD_A_EMAIL, 'e2e/offline/*.spec.ts')
  await optionalState('offline-guard-b.json', OFFLINE_GUARD_B_EMAIL, 'e2e/offline/*.spec.ts')
}
