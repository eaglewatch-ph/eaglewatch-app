import 'server-only'
import { enrichInboxRows } from './resolve-detachment-names'
import { renderPersonalNotif, personalNotifHref } from './render-personal'
import { adminNotificationActions, adminNotificationHref, type NotificationAction } from './admin-notification-href'
import { supervisorNotificationHref } from './supervisor-notification-href'
import { profileName } from '@/lib/profiles/profile-names'

// The unified select columns — exported so the bell loader can share the same query.
export const UNIFIED_SELECT_COLS =
  'source, id, key, severity, topic, action_required, title, body, payload, created_at, detachment_id, related_request_id, related_movement_id, related_guard_id, status, acknowledged_at, acknowledged_by, read_by_me, pending, archived'

/** Flat enriched row — same shape as InboxRow but without pagination-specific fields. */
export type EnrichedRow = {
  id: string
  source: 'admin' | 'personal' | 'supervisor'
  type: string
  label: string
  severity: string
  topic: string
  title: string
  body: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload: Record<string, any> | null
  created_at: string
  detachment_id: string | null
  resource_type: null
  resource_id: null
  status: 'unread' | 'acknowledged' | null
  pending: boolean
  action_required: boolean
  read_by_me: boolean
  archived: boolean
  acknowledged_at: string | null
  acknowledged_by_name: string | null
  href: string | null
  /** Secondary actions beside "Open" (server-built, rendered as given): e.g. Review placement on a loan return check. */
  actions: NotificationAction[]
}

/**
 * Takes raw `v_notification_center` rows and returns enriched flat objects
 * with resolved title, body, href, and label for all three sources.
 *
 * Called from both the notifications page and the bell loader so both stay DRY.
 */
export async function enrichUnifiedRows(
  supabase: any,
  rawRows: any[],
  isAdmin: boolean,
  isSupervisor = false,
): Promise<EnrichedRow[]> {
  if (!rawRows.length) return []

  // ── Registry meta: per-(source,key) human label ──────────────────────────
  const { data: regRows, error: regError } = await (supabase as any)
    .from('notification_registry')
    .select('source, key, label')
  if (regError) console.error('[enrich-unified] registry read failed', { error: regError })
  const labelMap: Record<string, string> = {}
  for (const r of regRows ?? []) labelMap[`${r.source}:${r.key}`] = r.label ?? ''

  // ── Enrich detachment names (fills facts.detachmentName) ─────────────────
  const enriched = await enrichInboxRows(supabase, rawRows)

  // ── Resolve acknowledged_by → name (admin rows only) ─────────────────────
  const acknowledgedByIds = [
    ...new Set(
      enriched
        .map((r: any) => r.acknowledged_by)
        .filter((id: any): id is string => typeof id === 'string'),
    ),
  ]
  const profileMap: Record<string, string> = {}
  if (acknowledgedByIds.length > 0) {
    const { data: profiles, error: profilesError } = await (supabase as any)
      .from('profiles')
      .select('id, full_name, first_name, last_name')
      .in('id', acknowledgedByIds)
    if (profilesError) console.error('[enrich-unified] acknowledger read failed', { error: profilesError })
    for (const p of profiles ?? []) {
      profileMap[p.id] = profileName(p) ?? ''
    }
  }

  // ── Batch-fetch personal-row joins (guard_requests + related guards) ──────
  const personalRows = enriched.filter((r: any) => r.source === 'personal')
  const requestIds = [
    ...new Set(personalRows.map((r: any) => r.related_request_id).filter(Boolean) as string[]),
  ]
  const guardIds = [
    ...new Set(personalRows.map((r: any) => r.related_guard_id).filter(Boolean) as string[]),
  ]

  type GuardRequestJoin = {
    id: string
    request_type: string
    start_date: string
    end_date: string | null
    employees: { full_name: string | null } | null
  }
  const reqMap: Record<string, GuardRequestJoin> = {}
  if (requestIds.length > 0) {
    const { data: reqs, error: reqsError } = await (supabase as any)
      .from('guard_requests')
      .select('id, request_type, start_date, end_date, employees!subject_guard_id(full_name)')
      .in('id', requestIds)
    if (reqsError) console.error('[enrich-unified] guard request read failed', { error: reqsError })
    for (const req of reqs ?? []) reqMap[req.id] = req
  }

  const guardMap: Record<string, { full_name: string | null }> = {}
  if (guardIds.length > 0) {
    const { data: guards, error: guardsError } = await (supabase as any)
      .from('employees')
      .select('id, full_name')
      .in('id', guardIds)
    if (guardsError) console.error('[enrich-unified] guard read failed', { error: guardsError })
    for (const g of guards ?? []) guardMap[g.id] = g
  }

  // ── Flatten to plain serializable objects ─────────────────────────────────
  return enriched.map((r: any): EnrichedRow => {
    const source: 'admin' | 'personal' | 'supervisor' = r.source ?? 'admin'

    let title: string
    let body: string
    let href: string | null
    let actions: NotificationAction[] = []

    if (source === 'personal') {
      const req = r.related_request_id ? reqMap[r.related_request_id] : null
      const rendered = renderPersonalNotif(r.key, r.payload ?? null, {
        guardRequest: req
          ? {
              request_type: req.request_type as any,
              start_date: req.start_date,
              end_date: req.end_date ?? null,
              subjectGuardName: req.employees?.full_name ?? null,
            }
          : null,
        relatedGuardName: r.related_guard_id
          ? (guardMap[r.related_guard_id]?.full_name ?? null)
          : null,
      })
      title = rendered.title
      body = rendered.body
      href = personalNotifHref(
        r.key,
        r.payload ?? null,
        r.related_movement_id ?? null,
        r.related_request_id ?? null,
        isAdmin,
        isSupervisor,
      )
    } else if (source === 'supervisor') {
      title = r.title ?? ''
      body = r.body ?? ''
      href = supervisorNotificationHref(r.key, r.topic ?? null, r.payload ?? null, r.detachment_id ?? null)
    } else {
      // admin
      title = r.title ?? ''
      body = r.body ?? ''
      href = adminNotificationHref(r.key, r.topic ?? null, r.payload ?? null)
      actions = adminNotificationActions(r.key, r.payload ?? null)
    }

    return {
      id: r.id,
      source,
      type: r.key ?? '',
      label: labelMap[`${source}:${r.key}`] ?? '',
      severity: r.severity ?? 'low',
      topic: r.topic ?? '',
      title,
      body,
      payload: r.payload ?? null,
      created_at: r.created_at,
      detachment_id: r.detachment_id ?? null,
      resource_type: null,
      resource_id: null,
      status: (r.status as 'unread' | 'acknowledged' | null) ?? null,
      pending: r.pending ?? false,
      action_required: r.action_required ?? false,
      read_by_me: r.read_by_me ?? false,
      archived: r.archived ?? false,
      acknowledged_at: r.acknowledged_at ?? null,
      acknowledged_by_name: r.acknowledged_by ? (profileMap[r.acknowledged_by] ?? null) : null,
      href,
      actions,
    }
  })
}
