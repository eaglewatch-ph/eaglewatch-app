// Signs a seeded fixture user in the same way e2e/fixtures/global-setup.ts does (signInWithPassword, then
// @supabase/ssr serialises the session into the exact `sb-<ref>-auth-token` cookie chunks the app expects), but returns
// the cookies for a browser context bound to the SMOKE server's origin (127.0.0.1:PIPELINE_SMOKE_PORT) rather than
// writing a storage-state file for localhost:4000. Env comes from scripts/verify.mjs (dedicated Supabase + the fixture
// users of e2e/fixtures/test-env.sh); nothing here ever picks a Supabase URL of its own.
import { createServerClient } from '@supabase/ssr'
import { createClient } from '@supabase/supabase-js'

type SessionCookie = { name: string; value: string; url: string }

function need(name: string): string {
  const v = process.env[name]
  if (!v) throw new Error(`[smoke] missing env ${name} (run through scripts/verify.mjs, which provides it)`)
  return v
}

export async function sessionCookies(email: string, origin: string): Promise<SessionCookie[]> {
  const url = need('NEXT_PUBLIC_SUPABASE_URL')
  const anon = need('NEXT_PUBLIC_SUPABASE_ANON_KEY')
  const password = need('E2E_TEST_PASSWORD')

  const plain = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false } })
  const { data, error } = await plain.auth.signInWithPassword({ email, password })
  if (error || !data.session) throw new Error(`[smoke] sign-in failed for ${email}: ${error?.message ?? 'no session'}`)

  const collected: { name: string; value: string }[] = []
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
  if (collected.length === 0) throw new Error(`[smoke] no auth cookies were written for ${email}`)
  return collected.map(({ name, value }) => ({ name, value, url: origin }))
}
