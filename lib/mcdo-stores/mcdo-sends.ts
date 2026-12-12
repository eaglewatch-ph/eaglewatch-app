import 'server-only'

// McDo form auto-send glue for the store screens (reconcile, store editor).
// `admin` is the service-role client: invalidate_mcdo_sends is service_role
// only, and the held counts come from a service_role-only RPC (the page has
// already passed its own access check). `any` only at the Supabase boundary while
// the generated types lag the new tables/RPC.
type Admin = { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<any>; from: (t: string) => any }

/**
 * Re-check every unlocked send row of each detachment after its store link or store
 * data changed (invalidate_mcdo_sends only touches unlocked rows, so sent rows stay as
 * they are). Best effort by design: the link/edit has already committed, so a failure
 * here is logged and swallowed; the 10-minute hold sweep is the backstop. Answers false when any re-check failed; the callers (reconcile, store import)
 * ignore it. The store save does NOT call this: mcdo_save_store re-decides inside its own transaction under app.mcdo_store_edit. Calling it from the
 * store save would run an unmarked invalidate_mcdo_sends and reset another store's reports, held or released (#2524, #2722).
 */
export async function invalidateMcdoSendsForDetachments(
  admin: Admin,
  detachmentIds: Iterable<string | null | undefined>,
  reason: string,
): Promise<boolean> {
  const ids = [...new Set([...detachmentIds].filter((x): x is string => !!x))].sort()
  let allOk = true
  for (const detachmentId of ids) {
    try {
      const { error } = await admin.rpc('invalidate_mcdo_sends', {
        p_uir_ids: null, p_detachment_id: detachmentId, p_our_type: null, p_reason: reason,
      })
      if (error) { allOk = false; console.error('[mcdo-sends] invalidate after store change failed', { detachmentId, kind: reason, error }) }
    } catch (error) {
      allOk = false
      console.error('[mcdo-sends] invalidate after store change threw', { detachmentId, kind: reason, error })
    }
  }
  return allOk
}

export type HeldCounts = { ok: true; counts: Record<string, number> } | { error: true }

// Both counts come from ONE grouped query in the database that returns ONE jsonb object {detachment_id: count}, so no row cap can truncate it.
// Throws on a failed read; each loader below turns that into { error: true } with its own constant log message.
async function readCountsRpc(admin: Pick<Admin, 'rpc'>, fn: string): Promise<Record<string, number>> {
  const { data, error } = await admin.rpc(fn, {})
  if (error) throw error
  const counts: Record<string, number> = {}
  for (const [id, held] of Object.entries((data ?? {}) as Record<string, number | string>)) counts[id] = Number(held)
  return counts
}

/**
 * Approved UIRs held for a missing store link, counted per detachment (a UIR's detachment is its own, else its store's, as the sender
 * resolves it). One grouped query in the database (mcdo_held_counts_by_detachment, service_role only), not a paged read of every held row
 * on each render. A failed read is { error: true }.
 */
export async function loadHeldCountsByDetachment(admin: Pick<Admin, 'rpc'>): Promise<HeldCounts> {
  try {
    return { ok: true, counts: await readCountsRpc(admin, 'mcdo_held_counts_by_detachment') }
  } catch (error) {
    console.error('[mcdo-sends] held count read failed', { error })
    return { error: true }
  }
}

/**
 * Reports of a roving post held because no store is picked (hold reason no_roving_pick), counted per detachment (mcdo_roving_pick_counts_by_detachment,
 * service_role only; a separate function so the shape the deployed held count reads never changes). A failed read is { error: true }.
 */
export async function loadRovingPickCounts(admin: Pick<Admin, 'rpc'>): Promise<HeldCounts> {
  try {
    return { ok: true, counts: await readCountsRpc(admin, 'mcdo_roving_pick_counts_by_detachment') }
  } catch (error) {
    console.error('[mcdo-sends] roving pick count read failed', { error })
    return { error: true }
  }
}
