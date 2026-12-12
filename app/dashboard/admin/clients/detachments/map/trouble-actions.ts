'use server'
// Read-only reader for the ops-map Trouble lens (PR9b fold i). The lens UI is a
// client component and can't import the server-only lib/trouble/data.ts loader,
// so this thin action wraps it. requireAdmin-gated, per-category RBAC inside
// getTroubleAccess — read-only, so allowlisted in the rate-limit scan
// (precedent: workforce-actions.ts / heat-actions.ts).
import { requireAdmin } from '@/lib/auth'
import { getTroubleAccess, loadTroubleEvents } from '@/lib/trouble/data'
import type { TroubleEvent, TroubleAccess } from '@/lib/trouble/types'

// authz-ok: delegates — getTroubleAccess (lib/trouble/data.ts) resolves canViewSection per category and loadTroubleEvents runs only the permitted reads, so an admin restricted from all three gets an empty list
export async function loadOpsTroubleEvents(): Promise<{ events: TroubleEvent[]; access: TroubleAccess }> {
  await requireAdmin()
  const access = await getTroubleAccess()
  const events = await loadTroubleEvents(access)
  return { events, access }
}
