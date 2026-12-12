// lib/dashboard/anomalies/rules/notification-kind-disabled.ts
//
// Flags notification kinds that have been switched off in Settings for more
// than 30 days — deliberate silence that may have outlived its reason (e.g. a
// kind muted during an incident and forgotten). Informational: the fix is
// either re-enable it or leave it off knowingly.

import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import type { Severity } from '../thresholds'

const KEY = 'notification-kind-disabled'
const LABEL = 'Notification rules switched off for 30+ days'
const CLASSIFICATION = 'operations' as const
const DRILL = '/dashboard/admin/anomalies/notification-kind-disabled'
const SETTINGS = '/dashboard/admin/notifications/settings'
const THRESHOLD_DAYS = 30

export type DisabledRow = {
  source: string
  key: string
  label: string | null
  enabled: boolean
  disabled_at: string | null
}

/** Pure: rows disabled continuously for more than THRESHOLD_DAYS. Rows with no
 *  disabled_at (pre-backfill data) are skipped — no timestamp, no claim. */
export function findLongDisabledKinds(rows: DisabledRow[], now: Date): AnomalyItem[] {
  const cutoff = now.getTime() - THRESHOLD_DAYS * 86400000
  const items: AnomalyItem[] = []
  for (const r of rows) {
    if (r.enabled || !r.disabled_at) continue
    const at = new Date(r.disabled_at)
    if (Number.isNaN(at.getTime()) || at.getTime() > cutoff) continue
    const since = at.toLocaleDateString('en-PH', {
      timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric',
    })
    items.push({
      id: `${r.source}:${r.key}`,
      name: r.label || r.key,
      subText: `Disabled since ${since}`,
      href: SETTINGS,
      severity: 'warn',
    })
  }
  return items.sort((a, b) => a.name.localeCompare(b.name))
}

const EMPTY_OK: AnomalyResult = {
  key: KEY, label: LABEL, classification: CLASSIFICATION,
  count: 0, severity: 'ok', items: [], drillHref: DRILL,
}
const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

export const notificationKindDisabledRule: AnomalyRule = {
  key: KEY, label: LABEL, classification: CLASSIFICATION,
  async compute({ supabase }): Promise<AnomalyResult> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any)
      .from('notification_registry')
      .select('source, key, label, enabled, disabled_at')
      .eq('enabled', false)
    if (error) return UNAVAILABLE
    const items = findLongDisabledKinds((data ?? []) as DisabledRow[], new Date())
    const severity: Severity = items.length > 0 ? 'warn' : 'ok'
    return {
      ...EMPTY_OK,
      count: items.length,
      severity,
      items,
      subtitle: items.length > 0 ? `${items.length} notification rule(s) muted for over ${THRESHOLD_DAYS} days` : undefined,
      subtitleTone: 'info',
    }
  },
}
