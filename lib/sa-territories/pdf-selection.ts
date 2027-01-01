// Which stores the Territories PDF prints: the territory rows (no homes, session client) joined to the roll-up and run
// through the screen's own predicate. A failed read, or a picked store the roll-up lacks, throws; the route answers with
// its normal error.
import 'server-only'
import type { ShiftRollup } from '@/lib/store-shifts/load-shift-rollup'
import type { StoreSelection } from '@/lib/store-shifts/pdf/build'
import { TERRITORY_CLIENTS, type TerritoryClientKey } from './clients'
import { loadTerritoryStores } from './load'
import { groupOptions, regionOptions } from './region'
import { SHIFT_CONFIGS, toTerritoryRollup } from './rollup'
import { describeListFilters, filterListStores, joinStores, listBrands, parseListFilters, storeSaText } from './store-list'

export async function loadTerritorySelection(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- structural Supabase client (repo pattern at the typed-Database boundary)
  supabase: any,
  clientKey: TerritoryClientKey,
  roll: ShiftRollup,
  searchParams: URLSearchParams,
): Promise<StoreSelection> {
  const client = TERRITORY_CLIENTS[clientKey]
  const { stores, sas } = await loadTerritoryStores(supabase, clientKey)
  const rollup = toTerritoryRollup(roll, SHIFT_CONFIGS[clientKey], null)
  const territory = stores.map((c) => c.store)
  const filters = parseListFilters(searchParams, client, {
    regions: regionOptions(territory, client.regionGroup),
    groups: groupOptions(territory),
    brands: listBrands(roll.perStore),
  })
  const saNames = new Map(sas.map((s) => [s.employeeId, s.name]))
  const picked = filterListStores(joinStores(stores, rollup), filters, { client, saNames, rollup })
  // The PDF's rows come from the roll-up, so such a store would be left out of it.
  if (picked.some((s) => !s.roll)) throw new Error('Territories PDF: a listed store has no hours and guards')
  const words = describeListFilters(filters, client)
  return {
    ids: new Set(picked.map((s) => s.id)),
    saText: new Map(picked.map((s) => [s.id, storeSaText(s, saNames)])),
    filterDesc: words.length > 0 ? words.join(' · ') : null,
  }
}
