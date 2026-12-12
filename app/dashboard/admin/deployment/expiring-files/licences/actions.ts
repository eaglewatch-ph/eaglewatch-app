'use server'

// Notify now + the ticked-guard drift check for the admin Licences tab. The page that shows the button is not a control: every export here
// is its own endpoint, so each one gates itself (h13). Notify now needs the Deployment section EDIT right (denials throw); the drift check is
// a read of the same list the tab renders, so it needs the VIEW right the tab itself needs.

import { canEditSection, canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { todayPHT } from '@/lib/datetime/pht'
import { loadAllLicenceRows, parseLicenceListParams } from '@/lib/doc201/licence-list'
import { intersectListed, parseNotifyIds, sendLicenceNotifyNow, type NotifyNowActionResult } from '@/lib/doc201/licence-notify-action'
import { createAdminClient } from '@/lib/supabase/admin'
import { withRateLimit } from '@/lib/rate-limit/wrap'

async function _notifyLicencesNow(_user: { id: string }, employeeIds: string[]): Promise<NotifyNowActionResult> {
  const access = await getAdminAccess()
  if (!access?.isAdmin || !canEditSection(access, 'deployment')) throw new Error('Forbidden: deployment edit access required')
  const parsed = parseNotifyIds(employeeIds)
  if (!parsed.ok) return { error: parsed.error }
  return sendLicenceNotifyNow({ actorUserId: access.userId, ids: parsed.ids, outOfScope: [] })
}

/** Which of `ids` are still in the filtered list (every row, not just the page) — the tab's "no longer listed" check. */
async function _listedLicenceIds(
  _user: { id: string }, sp: Record<string, string | undefined>, ids: string[],
): Promise<{ ok: true; data: string[] } | { error: string }> {
  const access = await getAdminAccess()
  if (!access?.isAdmin || !canViewSection(access, 'deployment')) throw new Error('Forbidden: deployment access required')
  if (!Array.isArray(ids) || ids.length > 200) return { error: 'Ask about at most 200 guards at a time.' }
  const today = todayPHT()
  const rows = await loadAllLicenceRows(createAdminClient(), today, parseLicenceListParams(sp ?? {}, today), { all: true })
  return intersectListed(rows, ids)
}

export const notifyLicencesNow = withRateLimit(null, _notifyLicencesNow)
export const listedLicenceIds = withRateLimit(null, _listedLicenceIds)
