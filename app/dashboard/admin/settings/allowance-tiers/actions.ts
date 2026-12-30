// app/dashboard/admin/settings/allowance-tiers/actions.ts
'use server'

// No revalidatePath in saveTierVersion / saveSupportRates: TiersEditor and SupportRatesEditor
// router.refresh() on success and on every path where a write may have landed (one render per click).
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSettingsEdit } from '@/lib/admin-rbac/require'
import { SUPPORT_RATE_KEYS, parseSupportRate } from '@/lib/allowance/support-rates'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import { failureMessage } from '@/lib/option-lists/failure'

// The wording save_allowance_tier_version raises when the open version is no longer the one the page loaded (a stale editor).
const STALE_TIERS_MESSAGE = 'The tier schedule was changed since this page was opened. Reload the page and try again.'
// Raised for a start date inside the finished versions, where there may be no current tiers for the general sentence to name.
const PREVIOUS_END_MESSAGE = 'The start date is before the previous tiers end.'

export interface SaveTierVersionInput {
  effectiveFrom: string
  /** The open version the editor loaded (null = none was open); another save since then refuses this one. */
  expectedVersion: number | null
  rows: Array<{ threshold: number; amount: number; per_guard_addl: number }>
}

export async function saveTierVersion(
  input: SaveTierVersionInput
): Promise<{ ok: true; data: { version: number } } | { error: string }> {
  try {
    await requireAdmin()
    await requireSettingsEdit()
    const supabase = await createClient()

    if (input.rows.length === 0) return { error: 'At least one tier required.' }

    // One transaction in the database: close the open version + insert the new one, or neither (#3185).
    const { data, error } = await (supabase as any).rpc('save_allowance_tier_version', {
      p_effective_from: input.effectiveFrom,
      p_rows: input.rows,
      p_expected_version: input.expectedVersion,
    })
    if (error) {
      console.error('[allowance-tiers] could not save the new tier version', { error })
      // 22023 = the function refused the numbers or the date (its own fixed wording stays in SQL; this is the app's fixed sentence)
      if (error.code === '22023' && error.message === STALE_TIERS_MESSAGE) return { error: STALE_TIERS_MESSAGE }
      if (error.code === '22023' && error.message === PREVIOUS_END_MESSAGE) return { error: PREVIOUS_END_MESSAGE }
      if (error.code === '22023') return { error: 'The tiers were not saved. Check that every field is a number, no guard count repeats, nothing is negative, and the start date is not before the current tiers start.' }
      return { error: userFacingDbError(error, 'Could not save the new tier version. Please try again.') }
    }

    return { ok: true, data: { version: Number(data) } }
  } catch (e) {
    // A gate denial ("Forbidden: …") still reads as such; a redirect is rethrown; any other thrown error is logged, never shown.
    return { error: failureMessage(e, 'saveTierVersion', 'Could not save the new tier version. Please try again.', '[allowance-tiers] save tier version threw') }
  }
}

/**
 * Save the house rate for each support role (Safety Marshal / CCTV).
 *
 * Support roles are not tier-paid — they hold a fixed post, so there is no
 * headcount to look up. This is the starting figure the Allowance table shows
 * for them; a site that negotiated something different still overrides it per
 * detachment (`standard_override`), which always wins.
 *
 * A blank value CLEARS the default (the row is deleted) rather than storing
 * "0" — otherwise every support row would read ₱0.00 instead of "unset".
 */
export async function saveSupportRates(
  input: Record<string, string>,
): Promise<{ ok: true } | { error: string }> {
  try {
    await requireAdmin()
    await requireSettingsEdit()
    const supabase = await createClient()

    const upserts: { key: string; value: string }[] = []
    const clears: string[] = []
    for (const [position, key] of Object.entries(SUPPORT_RATE_KEYS)) {
      // Only a blank box clears: a missing field must not read as one and delete the stored rate.
      const raw: unknown = input[position]
      const rate = typeof raw === 'string' ? parseSupportRate(raw) : { ok: false as const }
      if (!rate.ok) return { error: `${position}: enter a valid amount, or leave blank to clear.` }
      if (rate.value === null) { clears.push(key); continue }
      upserts.push({ key, value: rate.value })
    }

    if (upserts.length) {
      const { error } = await (supabase as any)
        .from('app_settings')
        .upsert(upserts, { onConflict: 'key' })
      if (error) {
        console.error('[allowance-tiers] could not save the support rates', { code: error.code, error })
        return { error: userFacingDbError(error, 'Could not save the support rates. Please try again.') }
      }
    }
    if (clears.length) {
      const { error } = await (supabase as any).from('app_settings').delete().in('key', clears)
      if (error) {
        console.error('[allowance-tiers] could not clear the support rates', { code: error.code, error })
        // The upsert above is its own request: when it ran, those new amounts are already stored.
        return { error: userFacingDbError(error, upserts.length
          ? 'The new amounts were saved, but the cleared rate(s) could not be removed. Reload the page and check the rates.'
          : 'Could not clear the support rates. Please try again.') }
      }
    }

    return { ok: true }
  } catch (e) {
    return { error: failureMessage(e, 'saveSupportRates', 'Could not save the support rates. Please try again.', '[allowance-tiers] save support rates threw') }
  }
}
