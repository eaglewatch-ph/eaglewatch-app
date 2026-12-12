// app/dashboard/admin/notifications/settings/preview-actions.ts
'use server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { planAudience } from '@/lib/notifications/audience'
import { resolveAudience } from '@/lib/notifications/resolve-audience'
import { partitionAudience } from './audience-partition'
import type { AudienceTarget, NotificationSource } from '@/lib/notifications/registry-types'

export type AudiencePreviewResult =
  | { error: string }
  | {
      retain: boolean
      contextualLabels: string[]
      resolved: { names: string[]; count: number } | null   // null when nothing resolvable
    }

/** Resolve a registry row's role-based audience to real active recipient names.
 *  Admin-gated (same editor gate as the rest of the page). */
export async function previewNotificationAudience(
  source: NotificationSource, key: string,
): Promise<AudiencePreviewResult> {
  const access = await getAdminAccess()
  // `!access` alone is NOT an admin gate: getAdminAccess() returns non-null for
  // ANY authenticated session (see lib/admin-rbac/access.ts) — the tiers are
  // booleans inside it. With a bare !access check any signed-in guard or SA
  // could call this and get real recipient names back, and because the resolve
  // below runs on the SERVICE-ROLE client, RLS does not backstop it.
  // Same check as the sibling in settings/admin-classifications/actions.ts,
  // whose comment documents this exact trap.
  if (!access || !(access.isAdmin || access.isSuperAdmin || access.isDepartmentManager)) {
    return { error: 'Not authorized.' }
  }

  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: row } = await (admin as any).from('notification_registry')
    .select('audience').eq('source', source).eq('key', key).maybeSingle()
  if (!row) return { error: 'Unknown notification type.' }

  const audience = (row.audience ?? []) as AudienceTarget[]
  const part = partitionAudience(audience)
  if (part.retain) return { retain: true, contextualLabels: part.contextualLabels, resolved: null }
  if (!part.hasResolvable) return { retain: false, contextualLabels: part.contextualLabels, resolved: null }

  const plan = planAudience(audience)
  const ids = await resolveAudience(plan, {})   // empty ctx → role-based targets only
  if (ids.length === 0) {
    return { retain: false, contextualLabels: part.contextualLabels, resolved: { names: [], count: 0 } }
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: people } = await (admin as any).from('profiles')
    .select('full_name, email').in('id', ids)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const names = ((people ?? []) as any[]).map((p) => p.full_name || p.email || '(no name)').sort()
  return { retain: false, contextualLabels: part.contextualLabels, resolved: { names, count: ids.length } }
}
