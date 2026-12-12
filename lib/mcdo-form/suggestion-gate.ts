// The two guards around asking the AI for a McDo type, shared by every caller that asks (the sender's run and the approval kick).
//
//  - `suggestionsOpen`: the read-only preflight. While it says no, nobody asks: no stamp, no transition, no model call. (Asking anyway
//    stamps `ai_type_asked_at` and gives it back, two audit events per row per attempt.)
//  - `recordSuggestionBackstop`: an ask that came back 'not_attempted' means the preflight said "open" while the real reservation
//    refused. Whatever the cause, ask nobody for 30 minutes, so that mismatch costs one stamp pair, not one per attempt.
//
// The retry time lives in app_settings, so writing it is not a send-row transition and leaves no uir_mcdo_send_events row.
// This module deliberately does not import ai-type-suggest (the paid-call contract lists the files that reach the model): callers pass
// `aiSuggestionsAvailable` (or a test double) in as `available`.
// Logs: constant messages + Error objects only (h14).
import 'server-only'

import { createAdminClient } from '@/lib/supabase/admin'

/** ISO time before which no caller asks for type suggestions (set when an ask came back 'not_attempted'). */
export const KEY_SUGGEST_RETRY_AT = 'mcdo_form.suggest_retry_at'
export const SUGGEST_RETRY_AFTER_MS = 30 * 60_000

/** Reads and writes of the app_settings rows the gate uses. The sender passes its own (logging) accessors; the kick uses `appSettingsIo`. */
export type SuggestionSettingsIo = {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
}

/**
 * Read-only and fail-closed: anything but a clear "yes" (paused budget, no key slot, a failed read, or a recent 'not_attempted'
 * still inside its 30 minutes) means no asks. Never throws.
 */
export async function suggestionsOpen(
  io: Pick<SuggestionSettingsIo, 'get'>,
  clock: () => number,
  available: () => Promise<boolean>,
): Promise<boolean> {
  try {
    const retryAt = await io.get(KEY_SUGGEST_RETRY_AT)
    if (retryAt && clock() < Date.parse(retryAt)) return false
    return (await available()) === true
  } catch {
    return false
  }
}

/** Record "ask nobody for 30 minutes". A failed write is logged and never fails the caller. */
export async function recordSuggestionBackstop(io: Pick<SuggestionSettingsIo, 'set'>, clock: () => number): Promise<void> {
  try {
    await io.set(KEY_SUGGEST_RETRY_AT, new Date(clock() + SUGGEST_RETRY_AFTER_MS).toISOString())
  } catch (error) {
    console.error('[mcdo-form] could not record the suggestion retry time', { error })
  }
}

/** app_settings over the service-role client (what the kick uses; the client is created on first use, so a missing key fails closed in the preflight). */
export function appSettingsIo(clock: () => number, getClient: () => ReturnType<typeof createAdminClient> = createAdminClient): SuggestionSettingsIo {
  return {
    async get(key) {
      const { data, error } = await getClient().from('app_settings').select('value').eq('key', key).maybeSingle()
      if (error) throw new Error('mcdo-form app_settings read failed')
      return typeof data?.value === 'string' ? data.value : null
    },
    async set(key, value) {
      const { error } = await getClient().from('app_settings').upsert({ key, value, updated_at: new Date(clock()).toISOString() }, { onConflict: 'key' })
      if (error) throw new Error('mcdo-form app_settings write failed')
    },
  }
}
