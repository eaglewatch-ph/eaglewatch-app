import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { isActiveAccount } from './active'
import type { OptionListKey } from './registry'
import { optionListPermissions } from './permissions'
import type { ManagedOption, OptionListPerms } from './types'

const PAGE = 1000 // PostgREST max-rows; set-returning RPCs are capped too.

type UsageRow = { id: string; label: string; usage: number | string }

/**
 * Paged read of option_list_usage (service role): options WITH usage counts.
 * VIEW authorisation is the calling page's: only call it from a page whose
 * layout gate (requireAdminSection) admits the viewer, which keeps read-only
 * classifications able to see the list. Never call it from a guard-facing
 * page: offense text is admin/supervisor-only. ACTIVE status is checked here,
 * because this read bypasses RLS: a pending account that kept its admin roles
 * (and a cached middleware verdict) gets an empty list.
 */
export async function loadOptionListWithUsage(listKey: OptionListKey): Promise<ManagedOption[]> {
  if (!(await isActiveAccount())) return []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  const out: ManagedOption[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await admin.rpc('option_list_usage', { p_list_key: listKey }).range(from, from + PAGE - 1)
    if (error) throw new Error(`option_list_usage(${listKey}): ${error.message}`)
    const rows = (data ?? []) as UsageRow[]
    for (const r of rows) out.push({ id: r.id, label: r.label, count: Number(r.usage) })
    if (rows.length < PAGE) return out
  }
}

/**
 * Options + permissions for a PAGE that renders a combobox, degrading instead of
 * throwing: a transient option_list_usage failure (or a missing grant) must not
 * send the whole page to its error boundary. loadOptionListWithUsage itself
 * keeps throwing (never silently a short list); this is the page-level catch.
 * A stored value still renders ("not in list") and saves through the proxy input
 * with empty options, and perms are off so nothing can be added or managed blind.
 * `degraded` is true on the catch path only: the picker tells the user the list did not load
 * (an empty list otherwise looks like a list with no entries).
 */
export async function loadOptionListOrEmpty(
  listKey: OptionListKey,
): Promise<{ options: ManagedOption[]; perms: OptionListPerms; degraded: boolean }> {
  try {
    const [options, perms] = await Promise.all([loadOptionListWithUsage(listKey), optionListPermissions(listKey)])
    return { options, perms, degraded: false }
  } catch (err) {
    console.error('[option-lists] loadOptionListOrEmpty failed; rendering with an empty list', { listKey, error: err })
    return { options: [], perms: { canAdd: false, canManage: false }, degraded: true }
  }
}

/**
 * The CITY list on the caller's own session, with no counts. This is for
 * guard-facing pages. RLS lets an active user read list_key = 'city' and nothing
 * else, so this deliberately takes no list key.
 */
export async function loadCityOptionsForSession(): Promise<ManagedOption[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = (await createClient()) as any
  const out: ManagedOption[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('option_list_values').select('id, label').eq('list_key', 'city')
      .order('label', { ascending: true }).order('id', { ascending: true })
      .range(from, from + PAGE - 1)
    if (error) throw new Error(`option_list_values(city): ${error.message}`)
    const rows = (data ?? []) as { id: string; label: string }[]
    out.push(...rows)
    if (rows.length < PAGE) return out
  }
}
