// lib/dashboard/anomalies/rules/mistagged-single-post.ts
import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { singlePostDominantClientIds } from '@/lib/detachments/single-post-clients'

const KEY = 'mistagged-single-post'
const LABEL = 'Stores hidden from inspections'
const DRILL = '/dashboard/admin/anomalies/mistagged-single-post'
const CLASSIFICATION = 'operations' as const

/** Minimal detachment shape the pure core reasons over. */
export type MistagRow = {
  id: string
  name: string | null
  status: string
  client_id: string | null
  client_name: string | null
}

/**
 * PURE: from all ACTIVE detachments, the ones that are tagged `operational`
 * while sitting under a single-post-dominant client (Planet Sports, McDonald's,
 * …). Those clients' inspection forms hard-filter to `single_post`, so an
 * Operational store silently drops out of the store picker (the bug that hid
 * Abercrombie & Hollister). The dominant-client set is derived from the SAME
 * rows, so the rule needs no second query.
 */
export function pickMistaggedStores(rows: MistagRow[]): MistagRow[] {
  const dominant = new Set(singlePostDominantClientIds(rows))
  return rows.filter(
    (r) => r.status === 'operational' && r.client_id != null && dominant.has(r.client_id),
  )
}

// Operational stores under a mostly-single-post client. They vanish from that
// client's inspection form until re-tagged Single Post — an admin fixes it on
// the detachment's own page (or via the bulk status action on the list).
export const mistaggedSinglePostRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    let data: unknown[]
    try {
      // detachments has a single FK to clients (client_id), so the bare embed is
      // safe; pin it explicitly anyway per the multi-FK-embed convention.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const res = await (supabase as any)
        .from('detachments')
        .select('id, name, status, client_id, clients!client_id(name)')
        .in('status', DETACHMENT_ACTIVE_STATUSES as unknown as string[])
        .not('client_id', 'is', null)
      if (res.error) throw res.error
      data = res.data ?? []
    } catch {
      return { key: KEY, label: LABEL, classification: CLASSIFICATION, count: 0, severity: 'ok', items: [], drillHref: DRILL, unavailable: true }
    }

    const rows: MistagRow[] = (data as {
      id: string; name: string | null; status: string; client_id: string | null
      clients?: { name: string | null } | { name: string | null }[] | null
    }[]).map((d) => {
      const client = Array.isArray(d.clients) ? d.clients[0] : d.clients
      return { id: d.id, name: d.name, status: d.status, client_id: d.client_id, client_name: client?.name ?? null }
    })

    const flagged = pickMistaggedStores(rows).sort((a, b) =>
      (a.client_name ?? '').localeCompare(b.client_name ?? '') ||
      (a.name ?? '').localeCompare(b.name ?? ''),
    )

    const items: AnomalyItem[] = flagged.map((r) => {
      const client = r.client_name ?? 'its client'
      return {
        id: r.id,
        name: r.name || '(unnamed store)',
        href: `/dashboard/admin/clients/detachments/${r.id}`,
        subText: `${client} · tagged Operational — hidden from ${client} inspections`,
        severity: 'warn',
      }
    })

    const count = items.length
    return {
      key: KEY, label: LABEL, classification: CLASSIFICATION, count,
      severity: count > 0 ? 'warn' : 'ok', items, drillHref: DRILL,
      subtitle: count > 0 ? 'Re-tag as Single Post so they show in the inspection form' : undefined,
    }
  },
}
