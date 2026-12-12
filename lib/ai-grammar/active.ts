// Fresh active-account check for every AI grammar session entry point (spec
// §17.4.6) — the same is_active_user() RPC RLS uses, called through the
// USER client (never service-role) so it reflects the caller's own session.
// Machine entry points (the batch cron routes) never call this — they have
// no session and are gated by assertCronAuth only (Task B15).
import 'server-only'
import * as Sentry from '@sentry/nextjs'
import { createClient } from '@/lib/supabase/server'

type Rpc = { rpc: (fn: string) => PromiseLike<{ data: unknown; error: unknown }> }

export type AccountState = 'active' | 'inactive' | 'unknown'

// The ONE definition of "this session is an active account": the same is_active_user() RPC RLS uses, through the
// caller's own (user) client. THREE answers, because the two failures need opposite advice: 'inactive' is a verdict
// ("your account is not active"), 'unknown' is a failed question (RPC error, throw, a non-boolean answer: "try
// again"). Both fail CLOSED — only a literal true is 'active'. Also used by lib/dmc-add-guard.ts, whose free-text add
// writes with the service role and so skips the is_active_user() RLS its sibling actions rely on.
//
// Why lib/option-lists/active.ts stays a separate helper: it is NOT a different predicate — both test
// profiles.status = 'active' (is_active_user() is `exists (select 1 from profiles where id = auth.uid() and status =
// 'active')`, migration 20260604140001). They differ in plumbing: (a) CLIENT — option-lists uses the service-role
// client (createAdminClient(), bypassing RLS) so it works inside service-role actions, while this helper calls the
// RPC through the CALLER's session client; (b) AUTH PATH — option-lists identifies the user with the cached
// getAuthUser(), assertActiveAccount below with a live supabase.auth.getUser() network check; (c) CACHING —
// option-lists wraps in React cache() (request-scoped, so its callers read once per request), this helper is
// uncached. Merging them would swap which client's failure modes apply and drop that per-request cache.
export async function accountState(supabase: unknown): Promise<AccountState> {
  try {
    // The generated Database type is stale (repo convention), hence the structural cast.
    const { data, error } = await (supabase as Rpc).rpc('is_active_user')
    if (error) return 'unknown'
    if (data === true) return 'active'
    return data === false ? 'inactive' : 'unknown'
  } catch {
    return 'unknown'
  }
}

export const ACCOUNT_CHECK_UNAVAILABLE = "Couldn't check your account — try again."

/** A failed account check: leave a breadcrumb (the label only — never the error text) and return the sentence to show. */
export function noteAccountCheckUnavailable(): string {
  try { Sentry.addBreadcrumb({ category: 'account-check', message: 'unavailable', level: 'warning' }) } catch { /* best effort */ }
  return ACCOUNT_CHECK_UNAVAILABLE
}

// `reason` lets the review gate tell an ended session (the panel can say so and offer a way back) from an account
// that is genuinely not active (stays hidden) from a check that could not be made (a recoverable error). All three
// fail closed; every other caller reads only `.error`.
export type ActiveAccountResult =
  | { ok: true; userId: string }
  | { ok: false; error: string; reason: 'signed_out' | 'inactive' | 'unavailable' }

export async function assertActiveAccount(): Promise<ActiveAccountResult> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.', reason: 'signed_out' }

  const state = await accountState(supabase)
  if (state === 'unknown') return { ok: false, error: noteAccountCheckUnavailable(), reason: 'unavailable' }
  if (state !== 'active') return { ok: false, error: 'Your account is not active.', reason: 'inactive' }
  return { ok: true, userId: user.id }
}
