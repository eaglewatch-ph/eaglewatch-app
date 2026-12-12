// app/dashboard/admin/deployment/expiring-files/overview/drill-actions.ts
'use server'

// Client-side fetch path for the league table's per-detachment drill-down.
//
// Why this exists: selecting a detachment used to be a `router.push('?sel=…')`,
// which re-ran the ENTIRE Overview server render (movement summary, batch
// trend, renewed page, expiring strip, due-by-month, medical world state,
// ranked table AND the drill) for one panel's worth of data — seconds of wait
// — and tripped `app/dashboard/admin/loading.tsx`, whose skeleton collapsed
// the page height and bounced the viewport to the top. This action runs ONLY
// the drill query, so the panel fills in place with a skeleton and the rest of
// the tab never re-renders. The `?sel=` param is still kept in the URL (via
// history.replaceState client-side) so shared links keep working — page.tsx
// still server-renders the drill on first load.

import { todayPHT } from '@/lib/datetime/pht'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { loadDetachmentDocRows } from './queries'
import type { GuardDocRow } from '@/lib/doc201/portal-rows'

export async function loadDetachmentExpiredRows(
  detachmentId: string,
): Promise<{ ok: true; expired: GuardDocRow[] } | { error: string }> {
  if (!detachmentId) return { error: 'No detachment selected.' }

  // Same view gate the page carries (`deployment`), enforced here too because
  // a server action is its own entry point. Returns an error rather than
  // redirecting — the caller renders it inline in the panel.
  const access = await getAdminAccess()
  if (!access || !canViewSection(access, 'deployment')) {
    return { error: 'You do not have access to Deployment records.' }
  }

  // Rate-limit per user (default_server_action bucket), keeping the
  // `{ error: string }` shape the panel renders inline — same direct-gate
  // pattern as the idof accounting-notice action.
  const limit = await gate('default_server_action', `user:${access.userId}`, {
    userId: access.userId, resourceType: 'doc201_drill', resourceId: detachmentId,
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  try {
    const { expired, unavailable } = await loadDetachmentDocRows(detachmentId, todayPHT())
    // A failed read is not "no expired documents": the loader marks it, and the panel shows its retry box.
    if (unavailable) return { error: 'Couldn’t load this detachment’s expired documents — try again.' }
    return { ok: true, expired }
  } catch (e: any) {
    console.error('[doc201] loadDetachmentExpiredRows', { error: e })
    return { error: 'Couldn’t load this detachment’s expired documents — try again.' }
  }
}
