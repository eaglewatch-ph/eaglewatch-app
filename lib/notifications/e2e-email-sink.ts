// lib/notifications/e2e-email-sink.ts
//
// The CI e2e suite runs against a production build (`next start`, see
// .github/workflows/e2e.yml). Production treats a failed send as a failure
// (lib/training/invite-send.ts, app/auth/training-code/actions.ts), and CI has
// no Resend key, so an e2e "send" would fail where a real user's succeeds.
// The sink makes sendEmail report success without sending anything.
//
// Two locks, BOTH required, so it can never act on production:
//   - E2E_EMAIL_SINK === '1' (set only by e2e.yml's suite step), and
//   - NEXT_PUBLIC_SUPABASE_URL is a plain-http loopback address. Every
//     deployed build bakes in its hosted https Supabase URL, so even a
//     mistakenly-set flag does nothing there.

const LOOPBACK_SUPABASE = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/

export function e2eEmailSinkActive(env: Record<string, string | undefined> = process.env): boolean {
  return env.E2E_EMAIL_SINK === '1' && LOOPBACK_SUPABASE.test(env.NEXT_PUBLIC_SUPABASE_URL ?? '')
}
