// Server-only reader for the cross-detachment allowance summary shown on
// the Employee Profile (Supervisor Profile tab). Replaces the previous
// async-server-component pattern with a plain data fetcher invoked by a
// 'use server' action from a client component (see
// AllowanceAcrossDetachmentsClient.tsx).
//
// Loads the person's assignments, then computes every row through the shared pool-scope
// path (plan E2): a main's DC/ADC/Supervisor row is judged on the whole pool, its sub rows read "counted on main".

import { createClient } from '@/lib/supabase/server'
import { loadActiveTiers } from '@/lib/allowance/tiers'
import { loadSupportRates } from '@/lib/allowance/support-rates-server'
import { loadPoolScope } from '@/lib/allowance/pool-scope-loader'
import { allowanceKey, blankAllowance, type RowPoolInfo } from '@/lib/allowance/pool-scope'
import type { Position, Shift } from '@/lib/allowance/types'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export type CrossDetachmentAllowanceRow = {
  detachment_id: string
  detachment_name: string
  position: string | null
  shift: string | null
  client_subsidized: string | null
  agency_subsidized: string | null
  count_override: number | null
  standard_override: string | null
  handled: number | null
  standard: string | 'Pro-Rated' | null
  total_actual: number | null
  excess_lacking: number | null
  /** Pool context (plan E2). null/absent = plain own-detachment row. Plain JSON — crosses the server-action boundary. */
  pool?: RowPoolInfo | null
  /** What is recorded on THIS row (client + agency); equals total_actual except on pooled rows. */
  own_total_actual?: number | null
}

export type CrossDetachmentAllowanceResult = {
  rows: CrossDetachmentAllowanceRow[]
}

export async function getCrossDetachmentAllowance(
  employeeId: string,
): Promise<CrossDetachmentAllowanceResult> {
  const supabase = await createClient()
  const today = getRequestTodayPHT()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: assignments, error: asgErr } = await (supabase as any)
    .from('detachment_supervisors')
    .select('detachment_id, position, shift, detachments!inner(id, name)')
    .eq('employee_id', employeeId)
  if (asgErr) throw new Error(`Load assignments: ${asgErr.message}`)

  type Assignment = {
    detachment_id: string
    position: string | null
    shift: string | null
    detachments: { id: string; name: string } | null
  }
  const myAssignments = (assignments ?? []) as Assignment[]

  if (myAssignments.length === 0) return { rows: [] }

  const detIds = Array.from(new Set(myAssignments.map((a) => a.detachment_id)))

  const [loaded, tiers, supportRates] = await Promise.all([
    // Runs under the CALLER's session client (the portal card is a non-admin consumer: viewer RLS applies; never the service role).
    // Pool membership is today's topology, and `today` IS today here.
    loadPoolScope(supabase, detIds, today, { topologyDate: today }).catch((error: unknown) => {
      console.error('[allowance] cross-detachment pool scope failed', { employeeId, error })
      throw error
    }),
    loadActiveTiers(today),
    loadSupportRates(),
  ])

  const rows: CrossDetachmentAllowanceRow[] = myAssignments.map((a) => {
    const stored = loaded.storedByKey.get(allowanceKey(a.detachment_id, employeeId)) ?? blankAllowance(a.detachment_id, employeeId)
    const computed = loaded.scope.compute({
      detachmentId: a.detachment_id,
      self: { employee_id: employeeId, position: a.position as Position, shift: a.shift as Shift },
      tiers,
      supportRates,
    })
    return {
      detachment_id: a.detachment_id,
      detachment_name: a.detachments?.name ?? '—',
      position: a.position,
      shift: a.shift,
      client_subsidized: stored.client_subsidized,
      agency_subsidized: stored.agency_subsidized,
      count_override: stored.count_override,
      standard_override: stored.standard_override,
      handled: computed.handled,
      standard: computed.standard,
      total_actual: computed.total_actual,
      excess_lacking: computed.excess_lacking,
      own_total_actual: computed.own_total_actual,
      pool: computed.pool,
    }
  })

  return { rows }
}
