// lib/sa-territories/rollup.ts
//
// The hours / guards / data-quality roll-up behind the Territories list, loaded beside the map's own data. It runs the same
// loader as the Dashboard under the viewer's OWN session (never the admin client): guard phones are decided per login.
import 'server-only'
import { loadShiftRollup, type ShiftRollup } from '@/lib/store-shifts/load-shift-rollup'
import { MCDO_CONFIG, PS_CONFIG, type ClientShiftConfig } from '@/lib/store-shifts/clients'
import { buildStoreShiftCounts } from '@/lib/store-shifts/sa-workload'
import { windowCoverage } from '@/lib/store-shifts/window-coverage'
import { formatGroupLabel } from '@/lib/store-groups/label'
import { loadStoreGroups } from '@/lib/store-groups/snapshot'
import { createClient } from '@/lib/supabase/server'
import type { TerritoryClientKey } from './clients'
import { logReadFailure, resolveTerritoryClientId } from './load'
import type { TerritoryRollup } from './types'

export const SHIFT_CONFIGS: Record<TerritoryClientKey, ClientShiftConfig> = { mcdo: MCDO_CONFIG, planet_sports: PS_CONFIG }

/** The plain-data shape of a loaded roll-up (it crosses the RSC boundary, and the PDF filters on it). */
export function toTerritoryRollup(
  roll: ShiftRollup,
  config: ClientShiftConfig,
  storeGroups: Record<string, string> | null,
): Extract<TerritoryRollup, { ok: true }> {
  return {
    ok: true,
    stores: roll.perStore,
    dq: roll.dq,
    noWindowIds: [...windowCoverage(roll.perStore, roll.dq, config).problem],
    shiftCounts: buildStoreShiftCounts(roll.rows),
    phonesUnavailable: roll.phonesUnavailable,
    storeGroups,
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- structural Supabase client (repo pattern at the typed-Database boundary)
async function loadGroupLabels(supabase: any, clientKey: TerritoryClientKey): Promise<Record<string, string> | null> {
  try {
    const snapshot = await loadStoreGroups(supabase, await resolveTerritoryClientId(supabase, clientKey))
    const labels: Record<string, string> = {}
    for (const b of snapshot.branches) {
      if (b.storeGroup !== null) labels[b.id] = formatGroupLabel(b.storeGroup, snapshot.nameByGroup.get(b.storeGroup))
    }
    return labels
  } catch (e) {
    logReadFailure('store_groups', e)
    return null
  }
}

/** Never rejects: the page hands the promise to the client, which shows "could not load" for `{ ok: false }`. */
export async function loadTerritoryRollup(clientKey: TerritoryClientKey): Promise<TerritoryRollup> {
  try {
    // First, so the request's cookies are read before the response starts streaming.
    const supabase = await createClient()
    const config = SHIFT_CONFIGS[clientKey]
    const [roll, storeGroups] = await Promise.all([loadShiftRollup(supabase, config), loadGroupLabels(supabase, clientKey)])
    return toTerritoryRollup(roll, config, storeGroups)
  } catch (e) {
    logReadFailure('rollup', e)
    return { ok: false }
  }
}
