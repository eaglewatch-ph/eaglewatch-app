import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadShiftRollup } from './load-shift-rollup'
import { buildSnapshotRows } from './snapshot-rows'
import type { ClientShiftConfig } from './clients'

/**
 * Stamp today's (PHT) shift-mix snapshot for a client — one row per region —
 * so the Dashboard trend accrues forward history. Idempotent: upserts on
 * (snapshot_date, client_name, region). Runs under the service-role client.
 * `mcdo_shift_snapshots` is multi-client despite the name. Row math lives in
 * snapshot-rows.ts (shared with the Dashboard's live point).
 */
export async function snapshotShiftMix(config: ClientShiftConfig): Promise<{ date: string; rows: number }> {
  const admin = createAdminClient()
  const roll = await loadShiftRollup(admin, config)
  const rows = buildSnapshotRows(roll, config.clientName)
  const { error } = await (admin as unknown as {
    from: (t: string) => { upsert: (rows: unknown[], opts: { onConflict: string }) => Promise<{ error: unknown }> }
  })
    .from('mcdo_shift_snapshots')
    .upsert(rows, { onConflict: 'snapshot_date,client_name,region' })
  if (error) throw new Error(`[${config.clientName}] shift snapshot upsert failed: ${(error as { message?: string })?.message ?? String(error)}`)
  return { date: roll.refDate, rows: rows.length }
}
