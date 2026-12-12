// lib/notifications/registry-types.ts
import type { AdminClassification } from '@/lib/admin-rbac/sections'

export type NotificationSource = 'admin' | 'personal' | 'supervisor'
export type Severity = 'critical' | 'high' | 'medium' | 'low'
export type Channel = 'in_app' | 'email'

export type AudienceTarget =
  | { t: 'owner' }
  | { t: 'department_manager_global' }
  | { t: 'all_admins' }
  | { t: 'class_admin'; c: AdminClassification }
  | { t: 'class_manager'; c: AdminClassification }
  | { t: 'detachment_supervisor' }
  | { t: 'filing_supervisor' }
  | { t: 'subject_guard' }
  | { t: 'coguards' }
  | { t: 'filer' }
  | { t: 'assignee' }
  | { t: 'external_emails'; emails: string[] }
  | { t: 'specific_users'; ids: string[] }
  | { t: 'retain' }

export type NotificationMetaRow = {
  source: NotificationSource
  key: string
  label: string
  description: string
  topic: string
  severity: Severity
  action_required: boolean
  enabled: boolean
  channels: Channel[]
  mandatory: boolean
  audience: AudienceTarget[]
  route_via_registry: boolean
  added_on: string | null
  disabled_at?: string | null
  email_throttle_seconds?: number | null
  email_fanout_cap?: number | null
  email_digest_cadence?: 'daily' | 'weekly' | 'off' | null
}

/** Pure: the registry row, or a safe default when a notification fires
 *  that hasn't been seeded yet (never silently drop it). */
export function metaOrDefault(
  row: NotificationMetaRow | null,
  source: NotificationSource,
  key: string,
): NotificationMetaRow {
  if (row) return row
  return {
    source, key, label: key, description: '',
    topic: 'System / Other', severity: 'medium',
    action_required: false, enabled: true, channels: ['in_app'],
    mandatory: true, audience: [], route_via_registry: false, added_on: null,
  }
}
