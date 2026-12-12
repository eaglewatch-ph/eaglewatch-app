import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { buildRawLabels } from './sa-label'
import type { StoreGroupSnapshot } from './types'

export type RawSnapshot = {
  branches: Array<{ id: string; name?: string; store_group: number | null; status: string; sa_key: string; sa_name_raw: string | null }>
  names: Array<{ store_group: number; name: string }>
  relievers?: Array<{ store_group: number; detachment_id: string }>
}

const ACTIVE = new Set<string>(DETACHMENT_ACTIVE_STATUSES)

export function buildSnapshot(raw: RawSnapshot | null | undefined): StoreGroupSnapshot {
  const branches = (raw?.branches ?? []).map((b) => ({
    id: b.id, name: b.name ?? b.id, storeGroup: b.store_group, status: b.status, saKey: b.sa_key, saNameRaw: b.sa_name_raw,
  }))
  const groupById = new Map<string, number | null>()
  const statusById = new Map<string, string>()
  const saKeyById = new Map<string, string>()
  const nameById = new Map<string, string>()
  const membersByGroup = new Map<number, string[]>()
  for (const b of branches) {
    groupById.set(b.id, b.storeGroup)
    statusById.set(b.id, b.status)
    nameById.set(b.id, b.name)
    saKeyById.set(b.id, b.saKey)
    if (b.storeGroup != null && ACTIVE.has(b.status)) {
      const list = membersByGroup.get(b.storeGroup) ?? []
      list.push(b.id)
      membersByGroup.set(b.storeGroup, list)
    }
  }
  for (const list of membersByGroup.values()) list.sort()
  const rawLabelBySaKey = buildRawLabels(raw?.branches ?? [])   // the one place raw SA spellings are decided
  const nameByGroup = new Map<number, string>((raw?.names ?? []).map((n) => [n.store_group, n.name]))
  const relieverByGroup = new Map<number, string>((raw?.relievers ?? []).map((r) => [r.store_group, r.detachment_id]))
  return { branches, groupById, statusById, saKeyById, nameById, rawLabelBySaKey, nameByGroup, relieverByGroup, membersByGroup }
}

export function emptySnapshot(): StoreGroupSnapshot {
  return buildSnapshot({ branches: [], names: [], relievers: [] })
}

/** One RPC, one statement, one snapshot: labels and membership can't come from two generations (spec §7.1). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadStoreGroups(supabase: any, clientId: string): Promise<StoreGroupSnapshot> {
  const { data, error } = await supabase.rpc('load_store_groups', { p_client_id: clientId })
  if (error) throw new Error(`Could not load store groups: ${error.message}`)
  return buildSnapshot(data as RawSnapshot)
}
