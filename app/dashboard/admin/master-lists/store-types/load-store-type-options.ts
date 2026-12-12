import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { isActiveAccount } from '@/lib/option-lists/active'
import { byLabel } from '@/components/managed-combobox/selection'
import type { ManagedOption } from '@/lib/option-lists/types'

type UsageRow = { id: string; name: string; usage: number | string }

/**
 * The store-type picker's options: every store type with the number of stores using it, ordered by name. The only
 * page reader of `store_type_usage` (service role). store_types has no `active` column, so every row is offered.
 *
 * VIEW authorisation is the calling page's (its layout gate). ACTIVE status is checked here because this read
 * bypasses RLS: a pending account that kept its admin roles gets `[]` and no notice (`degraded: false`), exactly
 * like `loadNctLabelOptions`. A failed read degrades instead of throwing: `{ options: [], degraded: true }`
 * (logged raw), so the store form still renders; the picker tells the user the list did not load. A store-type
 * list is a few dozen rows, far below PostgREST's 1,000-row cap, so the read does not page.
 */
export async function loadStoreTypeOptions(): Promise<{ options: ManagedOption[]; degraded: boolean }> {
  if (!(await isActiveAccount())) return { options: [], degraded: false }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (createAdminClient() as any).rpc('store_type_usage')
    if (error) throw error
    const options: ManagedOption[] = ((data ?? []) as UsageRow[])
      .map((r) => ({ id: r.id, label: r.name, count: Number(r.usage) }))
      .sort(byLabel)
    return { options, degraded: false }
  } catch (err) {
    console.error('[store-types] loadStoreTypeOptions failed; rendering with an empty list', err)
    return { options: [], degraded: true }
  }
}
