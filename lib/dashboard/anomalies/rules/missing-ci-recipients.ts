// Fires when an active site has ≥1 Critical Incident on record but has no
// client_email_recipients configured — meaning those incidents never reached
// the client contact. Scoped to real exposure (had incidents) so it stays
// actionable rather than matching the full ~278-site backlog (the remediation
// page owns that). Drilling goes to the data-completeness page's
// client_email_recipients tab.
//
// Inheritance: sites whose OWN client_email_recipients is empty but whose
// client has a non-empty client_email_recipients default are NOT flagged —
// they inherit the client-level default and incidents do reach the contact.

import type { AnomalyRule, AnomalyResult, AnomalyItem, AnomalyCtx } from '../types'
import { requireAdmin } from '@/lib/auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { siteInheritsClientRecipients } from '@/lib/detachments/data-gap'
import { dataCompletenessHref } from '@/lib/detachments/data-completeness-href'

const DRILL = dataCompletenessHref('client_email_recipients')

const BASE = {
  key: 'missing-ci-recipients',
  label: 'Sites with incidents, no client recipients',
  classification: 'deployment' as const,
  drillHref: DRILL,
}

const EMPTY_OK: AnomalyResult = { ...BASE, count: 0, severity: 'ok', items: [] }
const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

export type CiDetachmentRow = {
  id: string
  name: string
  client_id: string | null
  client_email_recipients: string[] | null
}

/**
 * Pure: from a list of active detachments (all statuses pre-filtered by caller),
 * return only those that are truly missing CI recipients — i.e. have no own
 * recipients AND do NOT inherit from a client that has a non-empty default.
 */
export function filterMissingCiRecipients(
  rows: CiDetachmentRow[],
  clientsWithRecipients: Set<string>,
): CiDetachmentRow[] {
  return rows.filter(
    (d) =>
      (d.client_email_recipients?.length ?? 0) === 0 &&
      !siteInheritsClientRecipients(d, clientsWithRecipients),
  )
}

export const missingCiRecipientsRule: AnomalyRule = {
  key: BASE.key,
  label: BASE.label,
  classification: BASE.classification,

  async compute(ctx: AnomalyCtx): Promise<AnomalyResult> {
    const { supabase } = ctx

    // 1. Load all active detachments with their own CI recipients + client FK.
    // Recipient lists are read by the server. The card's visibility goes by classification, so the admin role is demanded here.
    await requireAdmin()
    const { data: active, error } = await (createAdminClient() as any)
      .from('detachments')
      .select('id, name, client_id, client_email_recipients')
      .in('status', ['operational', 'single_post'])
    if (error) return UNAVAILABLE

    // 2. Fetch client-level CI recipient defaults — one small query (clients are
    //    few; never URL-bloating). Build a set of client_ids that have a non-empty
    //    default so we can exclude inheriting sites below.
    const { data: clientData, error: clientError } = await (createAdminClient() as any)
      .from('clients')
      .select('id, client_email_recipients')
    if (clientError) return UNAVAILABLE
    const clientsWithRecipients = new Set<string>()
    for (const c of (clientData ?? []) as {
      id: string
      client_email_recipients: string[] | null
    }[]) {
      if ((c.client_email_recipients ?? []).length > 0) {
        clientsWithRecipients.add(c.id)
      }
    }

    // 3. Narrow to sites with NO own recipients AND no client-level default to
    //    inherit. Sites that inherit are not a gap — incidents reach the client.
    const missing = filterMissingCiRecipients(
      (active ?? []) as CiDetachmentRow[],
      clientsWithRecipients,
    )

    if (missing.length === 0) return EMPTY_OK

    // 4. Tally incidents across ALL sites (small table), then intersect — avoids
    //    a ≥50-id .in() which would risk URL truncation (hard rule: no 100+ UUID
    //    .in()/.or(); chunk or RPC). sa_critical_incidents is bounded and small.
    const { data: incidents, error: incErr } = await (supabase as any)
      .from('sa_critical_incidents')
      .select('detachment_id')
    if (incErr) return UNAVAILABLE

    const incCount = new Map<string, number>()
    for (const r of (incidents ?? []) as { detachment_id: string | null }[]) {
      if (r.detachment_id)
        incCount.set(r.detachment_id, (incCount.get(r.detachment_id) ?? 0) + 1)
    }

    // 5. Keep only missing-recipient sites that actually had an incident.
    const exposed = missing.filter((d) => incCount.has(d.id))

    if (exposed.length === 0) return EMPTY_OK

    const items: AnomalyItem[] = exposed.map((d) => ({
      id: d.id,
      name: d.name,
      subText: `${incCount.get(d.id)} incident(s) — client not notified`,
      href: DRILL,
      severity: 'danger',
    }))

    const count = items.length
    return {
      ...BASE,
      count,
      severity: count > 0 ? 'danger' : 'ok',
      items,
      subtitle: `${count} active site(s) had incidents but have no client email recipients`,
    }
  },
}
