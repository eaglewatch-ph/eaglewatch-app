// Flags notification_registry rows whose recipient / delivery config means the
// notification won't actually reach anyone — or is structurally invalid (the
// class that error-boundaried the admin Notification Settings page on
// 2026-06-24). Normally zero. A DB CHECK constraint now hard-blocks the invalid
// case (a), so going forward this card mostly catches the soft "reaches nobody"
// states (b, c) — and stays a tripwire for (a) on any pre-constraint data.

import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import type { Severity } from '../thresholds'
import { validateRegistryPatch } from '@/lib/notifications/registry-validate'
import type { AudienceTarget } from '@/lib/notifications/registry-types'

const KEY = 'notification-misconfig'
const LABEL = "Notification rules that won't deliver"
const CLASSIFICATION = 'operations' as const
const DRILL = '/dashboard/admin/anomalies/notification-misconfig'
// Where an admin goes to fix one — turn on a channel, pick recipients, or
// correct the audience.
const SETTINGS = '/dashboard/admin/notifications/settings'

export type RegistryRow = {
  source: string
  key: string
  label: string | null
  enabled: boolean
  route_via_registry: boolean
  channels: string[] | null
  audience: AudienceTarget[] | null
}

const SEV_RANK: Record<Severity, number> = { danger: 0, warn: 1, ok: 2 }

/**
 * Pure: inspect registry rows and flag any that won't deliver as configured.
 * Three checks (a row can hit more than one → reasons are joined):
 *  1) malformed audience target — same rule as validateRegistryPatch; this is
 *     the class that crashed the settings render. severity `danger`.
 *  2) enabled but no delivery channel — silently delivers nothing. `warn`.
 *  3) custom routing with an empty audience — routes to nobody. `warn`.
 */
export function findNotificationMisconfigs(rows: RegistryRow[]): AnomalyItem[] {
  const items: AnomalyItem[] = []
  for (const r of rows) {
    const reasons: string[] = []
    let severity: Severity = 'warn'

    const audience = Array.isArray(r.audience) ? r.audience : []

    // (1) Reuse the write-path validator so the rule and the save path can
    // never disagree about what "malformed" means.
    const check = validateRegistryPatch({ audience })
    if (!check.ok) {
      reasons.push(`Invalid recipient setting (${check.error})`)
      severity = 'danger'
    }
    // (2) On, but nothing turned on to deliver it.
    if (r.enabled && (r.channels?.length ?? 0) === 0) {
      reasons.push('Turned on but no delivery channel (in-app and email both off) — reaches nobody')
    }
    // (3) Custom routing chosen, but no recipients picked.
    if (r.route_via_registry && audience.length === 0) {
      reasons.push('Custom routing with no recipients chosen — reaches nobody')
    }

    if (reasons.length > 0) {
      items.push({
        id: `${r.source}:${r.key}`,
        name: r.label || r.key,
        subText: reasons.join(' · '),
        href: SETTINGS,
        severity,
      })
    }
  }
  // Worst first, then alphabetical — danger surfaces at the top of the list.
  return items.sort(
    (a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity] || a.name.localeCompare(b.name),
  )
}

const EMPTY_OK: AnomalyResult = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,
  count: 0,
  severity: 'ok',
  items: [],
  drillHref: DRILL,
}
const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

export const notificationMisconfigRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    const { data, error } = await (supabase as any)
      .from('notification_registry')
      .select('source, key, label, enabled, route_via_registry, channels, audience')
    if (error) return UNAVAILABLE

    const items = findNotificationMisconfigs((data ?? []) as RegistryRow[])
    const count = items.length
    const severity: Severity = items.some((i) => i.severity === 'danger')
      ? 'danger'
      : count > 0
        ? 'warn'
        : 'ok'

    return {
      ...EMPTY_OK,
      count,
      severity,
      items,
      subtitle: count > 0 ? `${count} notification rule(s) won't deliver as configured` : undefined,
    }
  },
}
