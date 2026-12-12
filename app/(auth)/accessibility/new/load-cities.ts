import 'server-only'
import { loadCityOptionsForSession } from '@/lib/option-lists/load'
import type { ManagedOption } from '@/lib/option-lists/types'

/**
 * The City list for the guard-facing accessibility form, on the guard's own
 * session. Never throws: middleware forces stale guards onto this form, so a list
 * outage must not lock them out. With an empty list the field still takes a typed
 * city (allowFreeText) and the report's trigger adds it to the shared list on save.
 * `degraded` tells the form to say the list did not load.
 */
export async function loadGuardCityOptions(): Promise<{ options: ManagedOption[]; degraded: boolean }> {
  try {
    return { options: await loadCityOptionsForSession(), degraded: false }
  } catch (err) {
    console.error('[accessibility] city list unavailable; rendering the form with an empty list', err)
    return { options: [], degraded: true }
  }
}
