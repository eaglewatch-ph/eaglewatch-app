// lib/notifications/email-pause.ts
//
// Master "pause all emails" flag. Stored in app_settings so it can be flipped
// at runtime (unlike the EMAIL_NOTIFICATIONS_ENABLED env infra flag). Both raw
// Resend senders honour it (lib/notifications/email.ts + lib/email.ts).
import 'server-only'
import { cache } from 'react'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'

export const EMAIL_PAUSED_KEY = 'notifications.email_paused'
export const EMAIL_PAUSED_UNTIL_KEY = 'notifications.email_paused_until'

export type PauseWindow = 'indefinite' | '1h' | '4h' | '24h' | { untilIso: string }

/** Pure: is email effectively paused right now? Auto-resumes once `until` passes. */
export function computeEmailPaused(
  paused: string | null | undefined,
  until: string | null | undefined,
  nowMs: number,
): boolean {
  if (paused !== 'true') return false
  if (!until) return true                 // indefinite
  const t = Date.parse(until)
  if (Number.isNaN(t)) return true        // malformed → indefinite (fail-safe ON; admin can clear)
  return nowMs < t                         // expired → not paused
}

/** Pure: resolve a UI window choice to an absolute ISO (or null = indefinite). */
export function computePausedUntil(window: PauseWindow, nowMs: number): string | null {
  if (window === 'indefinite') return null
  if (typeof window === 'object') return window.untilIso
  const hours = window === '1h' ? 1 : window === '4h' ? 4 : 24
  return new Date(nowMs + hours * 3600_000).toISOString()
}

async function readPauseRows(): Promise<Map<string, string>> {
  if (!hasAdminClient()) return new Map()
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (admin as any).from('app_settings')
    .select('key, value').in('key', [EMAIL_PAUSED_KEY, EMAIL_PAUSED_UNTIL_KEY])
  // supabase-js resolves errors instead of throwing (h19): rethrow so the caller's
  // fail-open catch logs it and returns "not paused", same value as before.
  if (error) throw error
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new Map((data ?? []).map((r: any) => [r.key as string, r.value as string]))
}

/** Effective state for UI. Request-cached. FAIL-OPEN (not paused) on any error. */
export const getEmailPauseState = cache(async (): Promise<{ paused: boolean; until: string | null }> => {
  try {
    const map = await readPauseRows()
    const until = map.get(EMAIL_PAUSED_UNTIL_KEY) || null
    const paused = computeEmailPaused(map.get(EMAIL_PAUSED_KEY), until, Date.now())
    return { paused, until: paused ? until : null }
  } catch (e) {
    console.error('[email-pause] read failed; failing open (not paused)', { error: e })
    return { paused: false, until: null }
  }
})

/** Convenience boolean for the send chokepoints. Request-cached via getEmailPauseState. */
export const isEmailGloballyPaused = cache(async (): Promise<boolean> => {
  return (await getEmailPauseState()).paused
})
