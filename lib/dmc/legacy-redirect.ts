// Legacy SA DTR "DMC Print" links carry dates, not a period code. Period codes repeat across payroll batches with
// different dates per batch, so the date lookup has to run inside the store's own batch or it can land on another
// batch's period and the DMC page then reports "period not found".

type Row = { period_code: string } | null
// Supabase's query builder, narrowed to what these two lookups use (callers pass the real client).
type Db = { from: (table: string) => any }

/**
 * The period code a legacy DMC link should open, or null when none can be found (caller falls back to the DMC list).
 *
 * - Store has a payroll batch: that batch's period containing `periodStart`.
 * - Store has no batch: the old any-batch containment lookup, only so the DMC page can show its
 *   "this store has no payroll batch" message for the store (it names the fix).
 */
export async function resolveLegacyDmcPeriodCode(
  db: Db,
  args: { detachmentId: string; periodStart: string; periodEnd: string },
): Promise<string | null> {
  const { detachmentId, periodStart, periodEnd } = args

  const { data: det, error: detError } = await db
    .from('detachments')
    .select('batch_id')
    .eq('id', detachmentId)
    .maybeSingle()
  // A failed read or a missing store is not "store has no batch": the any-batch fallback could pick another
  // batch's period, so only a store row that was actually read with a null batch_id takes it.
  if (detError || !det) return null
  const batchId = (det as { batch_id: string | null }).batch_id ?? null

  if (batchId) {
    const { data, error } = await db
      .from('payroll_periods')
      .select('period_code')
      .eq('batch_id', batchId)
      .lte('start_date', periodStart)
      .gte('end_date', periodStart)
      .order('start_date', { ascending: true })
      .limit(1)
      .maybeSingle()
    if (error) return null
    return (data as Row)?.period_code ?? null
  }

  const { data, error } = await db
    .from('payroll_periods')
    .select('period_code')
    .lte('start_date', periodStart)
    .gte('end_date', periodEnd)
    .limit(1)
    .maybeSingle()
  if (error) return null
  return (data as Row)?.period_code ?? null
}
