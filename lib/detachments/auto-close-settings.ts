// lib/detachments/auto-close-settings.ts
// Kill switch for the nightly auto-close of ended stores (app_settings key
// `detachment_auto_close_enabled`). Default ON: a missing row, or an empty value
// (app_settings.value defaults to ''), means enabled; 'true' (trimmed, any case)
// is on; 'false' is off. The key is set by hand as free text, and a switch meant
// to STOP the job must fail to the safe side: ANY other value ('off', '0', 'no',
// a typo such as 'flase') is reported as `{ ok: false, reason: 'invalid' }`, which
// callers treat exactly like a failed read.
//
// Read with a SERVICE-ROLE client (app_settings RLS admits admins only, so a
// session client would read [] — not an error — for anyone else). A failed read
// (`reason: 'unreadable'`) or an unrecognised value (`reason: 'invalid'`) is
// `{ ok: false }` so callers can choose their safe side: the job makes no new
// closures; the Anomalies card says nothing about tonight.
//
// No reconcile path depends on this switch: it stops NEW closures only.

export const AUTO_CLOSE_SETTING_KEY = 'detachment_auto_close_enabled'

export type AutoCloseSetting =
  | { ok: true; enabled: boolean }
  | { ok: false; reason: 'unreadable' | 'invalid' }

/** Pure: the switch value for an app_settings row (or its absence). */
export function parseAutoCloseEnabled(value: string | null | undefined): AutoCloseSetting {
  const v = (value ?? '').trim().toLowerCase()
  if (v === '' || v === 'true') return { ok: true, enabled: true }
  if (v === 'false') return { ok: true, enabled: false }
  return { ok: false, reason: 'invalid' }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function readAutoCloseEnabled(sb: any): Promise<AutoCloseSetting> {
  try {
    const { data, error } = await sb
      .from('app_settings')
      .select('value')
      .eq('key', AUTO_CLOSE_SETTING_KEY)
      .maybeSingle()
    if (error) {
      console.error('[auto-close] setting read failed', { error })
      return { ok: false, reason: 'unreadable' }
    }
    const parsed = parseAutoCloseEnabled((data as { value: string | null } | null)?.value)
    // Constant message, no value: the setting is free text.
    if (!parsed.ok) console.error('[auto-close] setting value not recognised; no new closures')
    return parsed
  } catch (error) {
    console.error('[auto-close] setting read failed', { error })
    return { ok: false, reason: 'unreadable' }
  }
}
