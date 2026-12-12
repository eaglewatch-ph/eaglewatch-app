'use server'

import { createClient } from '@/lib/supabase/server'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { todayPHT } from '@/lib/datetime/pht'
import type { PanelPool } from './panel-data-helpers'
import { loadDetachmentPanel } from './panel-data-core'

export type DetachmentPanelData = {
  // This detachment's OWN people. on_duty / incoming follow the one on-duty rule (D3/D4): an issued assignment
  // order is incoming, never on duty; an SA counts only at the main office.
  rosterCounts: { on_duty: number; incoming: number; leave: number; awol: number }
  // The pool this detachment sits in (spec §4): a main carries the pooled figures, a sub only its main's identity.
  pool: PanelPool
  // ds/ns = permanent (regular) authorized posts; dsAug/nsAug = the SIGNED
  // change temporary lines make (augmentation +, temporary reduction −), so
  // ds+dsAug is the effective count. Both from the count ledger for today (PHT).
  // savedCount: the figures come from the store's saved guard count (no permanent IDOF covers it), not an IDOF line.
  idof: { ds: number; ns: number; dsAug: number; nsAug: number; validUntil: string | null; savedCount?: boolean } | null
  pendingMovements: number
  flaggedMovements: number
  pendingRequests: number
  openIas: number
  pendingItems: Array<{
    id: string
    guardName: string
    movementType: string
    status: 'pending' | 'flagged' | 'needs_review'
    createdAt: string
  }>
  // Quick-view contacts: the site's own phone (detachments.contact_number),
  // its Detachment Commander(s), and everyone else assigned to it in
  // detachment_supervisors (ADC, supervisors, support roles, SAs), each with
  // their mobile number. canOpenProfile says whether the viewer may open an
  // employee profile (human-resources section) — names render as plain text
  // otherwise.
  // The *Failed flags mark a read that errored, so the UI says "couldn't
  // load" instead of claiming the value is missing (which would prompt a
  // needless re-entry).
  contacts: {
    detachmentPhone: string | null
    phoneFailed: boolean
    commanders: Array<{ id: string; name: string; contact: string | null }>
    others: Array<{ id: string; name: string; position: string; shift: string | null; contact: string | null }>
    supervisorsFailed: boolean
    numbersFailed: boolean
    // False for clients-only viewers: the non-DC supervisors' numbers are
    // then not read at all (contact stays null) and the strip shows names
    // and roles only. Those numbers are otherwise surfaced only behind the
    // human-resources section (HR Supervisors / Security Assistants pages);
    // the DC's number is already shown to clients viewers (map pin popup,
    // critically-short CSV), so it is not gated further here.
    otherNumbersVisible: boolean
    canOpenProfile: boolean
  }
}

export async function getDetachmentPanelData(
  detachmentId: string,
): Promise<DetachmentPanelData | null> {
  const access = await getAdminAccess()
  // canViewSection also admits a profile with admin_classifications but no admin role; loadDetachmentPanel reads supervisor numbers with the service role (loadEmployeePii), so it needs the admin tier.
  if (!access || !access.isAdmin || !canViewSection(access, 'clients')) return null
  const supabase = await createClient()
  const loaded = await loadDetachmentPanel(supabase, detachmentId, todayPHT(), canViewSection(access, 'human-resources'))
  return loaded?.data ?? null
}
