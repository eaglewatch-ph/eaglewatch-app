import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { isActiveAccount } from '@/lib/option-lists/active'
import { bySortOrderThenLabel } from '@/components/managed-combobox/selection'
import type { ManagedOption } from '@/lib/option-lists/types'
import { errorCode } from '@/lib/deployment-stats/schema-errors'

type UsageRow = { id: string; label: string; active: boolean; system_key: string | null; usage: number | string }

/**
 * The tag-label picker's options: ACTIVE labels with their tag counts, the lock flag (system labels) and the
 * admins' sort order, in that order. The only page reader of `nct_label_usage` (service role).
 *
 * VIEW authorisation is the calling page's (its layout gate). ACTIVE status is checked here because this read
 * bypasses RLS: a pending account that kept its admin roles gets `[]` and no notice (`degraded: false`), exactly
 * like `loadOptionListWithUsage`. A failed read degrades instead of throwing: `{ options: [], degraded: true }`
 * (logged by code only), so the tag form still renders; the picker tells the user the list did not load.
 *
 * `nct_label_usage` does not return sort_order (no migration in this PR), so it is merged in by id from a second
 * read. A label created between the two reads simply sorts as 0. A label list is a few dozen rows, far below
 * PostgREST's 1,000-row cap, so neither read pages.
 */
export async function loadNctLabelOptions(): Promise<{ options: ManagedOption[]; degraded: boolean }> {
  if (!(await isActiveAccount())) return { options: [], degraded: false }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const admin = createAdminClient() as any
    const [usage, orders] = await Promise.all([
      admin.rpc('nct_label_usage'),
      admin.from('non_conforming_tag_labels').select('id, sort_order'),
    ])
    if (usage.error) throw usage.error
    if (orders.error) throw orders.error
    const sortOf = new Map<string, number>(((orders.data ?? []) as { id: string; sort_order: number }[]).map((r) => [r.id, Number(r.sort_order)]))
    const options: ManagedOption[] = ((usage.data ?? []) as UsageRow[])
      .filter((r) => r.active)
      .map((r) => ({ id: r.id, label: r.label, count: Number(r.usage), locked: r.system_key != null, sortOrder: sortOf.get(r.id) ?? 0 }))
      .sort(bySortOrderThenLabel)
    return { options, degraded: false }
  } catch (err) {
    console.error('[nct-labels] loadNctLabelOptions failed; rendering with an empty list', { code: errorCode(err) })
    return { options: [], degraded: true }
  }
}

/**
 * The Labels page's "Tags Using" column: every label id (ACTIVE and inactive) -> its tag count, exactly as
 * `nct_label_usage` counts it in SQL. Replaces a JS tally over an unpaged `non_conforming_tags` read, which
 * PostgREST caps at 1,000 rows. Same guards as above: VIEW authorisation is the page's; a pending account gets an
 * empty map (its RLS-bound read used to return nothing too). A failed read returns `null` (logged by code only) so the page
 * can show "unknown" rather than a 0 that reads as "safe to delete".
 */
export async function loadNctTagCounts(): Promise<Map<string, number> | null> {
  if (!(await isActiveAccount())) return new Map()
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const usage = await (createAdminClient() as any).rpc('nct_label_usage')
    if (usage.error) throw usage.error
    return new Map(((usage.data ?? []) as UsageRow[]).map((r) => [r.id, Number(r.usage)]))
  } catch (err) {
    console.error('[nct-labels] loadNctTagCounts failed; the Labels page shows unknown counts', { code: errorCode(err) })
    return null
  }
}
