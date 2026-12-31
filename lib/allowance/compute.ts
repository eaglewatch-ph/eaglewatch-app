// lib/allowance/compute.ts
import { createClient } from '@/lib/supabase/server'
import { loadActiveTiers } from './tiers'
import { loadSupportRates } from './support-rates-server'
import { loadPoolScope, type LoadedPoolScope } from './pool-scope-loader'
import { allowanceKey, blankAllowance, type HeadcountScope, type RowPoolInfo } from './pool-scope'
import type { ComputedAllowance, DetachmentHeadcount, Position, Shift, TierRow } from './types'
import type { SupportRates } from './support-rates'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export interface ComputeForDetachmentInput {
  detachmentId: string
  asOfDate?: string  // defaults to today in PHT
}

export interface ComputedSupervisorRow extends ComputedAllowance {
  detachment_id: string
  employee_id: string
  position: Position
  shift: Shift
  full_name: string
  guard_code: string | null
  client_subsidized: string | null
  agency_subsidized: string | null
  count_override: number | null
  standard_override: string | null
  /** Pool context (plan E2). null/absent = plain own-detachment row. Plain JSON — crosses the server-action boundary. */
  pool?: RowPoolInfo | null
  /** What is recorded on THIS row (client + agency); equals total_actual except on pooled rows. */
  own_total_actual?: number | null
}

function buildRows(loaded: LoadedPoolScope, detachmentId: string, tiers: TierRow[], supportRates: SupportRates): ComputedSupervisorRow[] {
  return (loaded.supervisorRows.get(detachmentId) ?? []).map((s) => {
    const stored = loaded.storedByKey.get(allowanceKey(detachmentId, s.employee_id)) ?? blankAllowance(detachmentId, s.employee_id)
    const computed = loaded.scope.compute({ detachmentId, self: { employee_id: s.employee_id, position: s.position, shift: s.shift }, tiers, supportRates })
    return {
      detachment_id: detachmentId, employee_id: s.employee_id, position: s.position, shift: s.shift,
      full_name: s.full_name ?? '—', guard_code: s.guard_code,
      // The row's OWN stored strings: the editable inputs must never show (or write back) a pooled sum.
      client_subsidized: stored.client_subsidized, agency_subsidized: stored.agency_subsidized,
      count_override: stored.count_override, standard_override: stored.standard_override,
      ...computed,
    }
  })
}

async function loadAll(detachmentId: string, asOf: string) {
  const supabase = await createClient()
  return Promise.all([
    // E-U1 / E2 recheck P2#3: pool MEMBERSHIP is judged at TODAY's topology even for a historical asOf (this API accepts asOfDate), so the
    // tab/compute readers and the HR review (E2b Step 7, same topologyDate) agree on who is in the pool. Headcounts/rows stay as-of.
    loadPoolScope(supabase, [detachmentId], asOf, { topologyDate: getRequestTodayPHT() }).catch((error: unknown) => {
      console.error('[allowance] pool scope load failed', { detachmentId, error })
      throw error
    }),
    loadActiveTiers(asOf),
    loadSupportRates(),
  ])
}

export async function computeAllowanceForDetachment(input: ComputeForDetachmentInput): Promise<{
  rows: ComputedSupervisorRow[]; headcount: DetachmentHeadcount; tiers: TierRow[]; headcountScope: HeadcountScope
  /** The allowance rows as stored, by allowanceKey: also there for someone `rows` has no line for. */
  storedByKey: LoadedPoolScope['storedByKey']
}> {
  const { detachmentId } = input
  const asOf = input.asOfDate ?? getRequestTodayPHT()
  const [loaded, tiers, supportRates] = await loadAll(detachmentId, asOf)
  // `tiers` is returned as well as used: the Supervisors tab renders the active tier version next to the rows.
  return {
    rows: buildRows(loaded, detachmentId, tiers, supportRates), tiers, storedByKey: loaded.storedByKey,
    headcount: loaded.scope.ownHeadcount(detachmentId), headcountScope: loaded.scope.headcountScope(detachmentId),
  }
}

/** E-P3: everything the tier-crossing hooks need after an IDOF write on `detachmentId`, from ONE pool/tier/rates load: its own
 *  rows, plus — when it is a live sub — its MAIN's rows (the main's supervisors are judged on the pool). A write on a main only
 *  affects the main (subs' own-scope rows never read the main's IDOFs; counted-on-main rows carry no Standard). */
export async function computeAllowanceForWrite(detachmentId: string): Promise<{ rows: ComputedSupervisorRow[]; mainId: string | null; mainName: string | null }> {
  const [loaded, tiers, supportRates] = await loadAll(detachmentId, getRequestTodayPHT())
  const hs = loaded.scope.headcountScope(detachmentId)
  const rows = buildRows(loaded, detachmentId, tiers, supportRates)
  if (hs.kind !== 'pool-sub') return { rows, mainId: null, mainName: null }
  return { rows: [...rows, ...buildRows(loaded, hs.mainId, tiers, supportRates)], mainId: hs.mainId, mainName: hs.mainName }
}
