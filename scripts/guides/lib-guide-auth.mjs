// scripts/guides/lib-guide-auth.mjs
//
// Shared sign-in helper for the guide capture + PDF scripts.
//
// Same approach as e2e/fixtures/global-setup.ts, in ESM so the standalone
// scripts here can use it: the app's /auth/callback only handles the PKCE
// `?code` flow, so an out-of-band magic link can't be driven. Instead sign the
// seeded fixture user in with `signInWithPassword` against the LOCAL stack and
// let @supabase/ssr's cookie writer produce the exact `sb-<ref>-auth-token`
// chunks the server expects, captured through a `setAll`-collecting adapter.
//
// Local stack only, by design — `assertLocal()` refuses anything else so a
// stray env file can never point these scripts at a real project.

import { createServerClient } from '@supabase/ssr'
import { createClient } from '@supabase/supabase-js'

/**
 * Refuse to run against anything but a local Supabase stack. The capture
 * fixture WRITES rows, so this guard is what keeps a mis-sourced env from
 * seeding a fabricated detachment into a real project.
 */
export function assertLocal(url) {
  const ok = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test((url ?? '').replace(/\/$/, ''))
  if (!ok) {
    throw new Error(
      `[guides] refusing to run against ${url ?? '(unset)'} — these scripts are local-stack only. ` +
        'Source e2e/fixtures/test-env.sh first.',
    )
  }
  return url
}

export function env() {
  const url = assertLocal(process.env.NEXT_PUBLIC_SUPABASE_URL)
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY
  const password = process.env.E2E_TEST_PASSWORD
  if (!anon || !service || !password) {
    throw new Error('[guides] missing NEXT_PUBLIC_SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY / E2E_TEST_PASSWORD — source e2e/fixtures/test-env.sh')
  }
  return { url, anon, service, password }
}

export function serviceClient() {
  const { url, service } = env()
  return createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } })
}

/**
 * Playwright cookies for `email`, scoped to `host` (the dev server's origin).
 */
export async function storageStateFor(email, host = 'localhost') {
  const { url, anon, password } = env()
  const signin = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false } })
  const { data, error } = await signin.auth.signInWithPassword({ email, password })
  if (error || !data.session) throw new Error(`[guides] sign-in failed for ${email}: ${error?.message ?? 'no session'}`)

  const collected = []
  const ssr = createServerClient(url, anon, {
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
  await ssr.auth.setSession({ access_token: data.session.access_token, refresh_token: data.session.refresh_token })
  if (collected.length === 0) throw new Error(`[guides] no auth cookies were written for ${email}`)

  const expires = Math.floor(Date.now() / 1000) + 60 * 60 * 24
  return {
    cookies: collected.map(({ name, value }) => ({
      name, value, domain: host, path: '/', expires,
      httpOnly: false, secure: false, sameSite: 'Lax',
    })),
    origins: [],
  }
}
