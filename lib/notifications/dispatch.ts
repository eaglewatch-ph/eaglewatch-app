// lib/notifications/dispatch.ts
import { getNotificationMeta, getNotificationMetaStrict } from './registry'
import { planAudience } from './audience'
import { resolveAudience, type AudienceContext } from './resolve-audience'
import type { Channel, NotificationMetaRow, NotificationSource } from './registry-types'

export type DispatcherName =
  | 'guard-requests' | 'movements' | 'arrival' | 'supervisor'
  | 'accessibility' | 'sa-payroll' | 'training' | 'discipline' | 'documents'
  | 'website-leads' | 'critical-incident' | 'store-shifts'

/** Per-dispatcher kill-switch. Set the env var to 'true' to force that whole
 *  dispatcher back to pre-2b (pure legacy) behavior without a deploy. */
const KILL_ENV: Record<DispatcherName, string> = {
  'guard-requests': 'NOTIF_REGISTRY_GUARD_REQUESTS_OFF',
  movements:        'NOTIF_REGISTRY_MOVEMENTS_OFF',
  arrival:          'NOTIF_REGISTRY_ARRIVAL_OFF',
  supervisor:       'NOTIF_REGISTRY_SUPERVISOR_OFF',
  accessibility:    'NOTIF_REGISTRY_ACCESSIBILITY_OFF',
  'sa-payroll':     'NOTIF_REGISTRY_SA_PAYROLL_OFF',
  training:         'NOTIF_REGISTRY_TRAINING_OFF',
  discipline:       'NOTIF_REGISTRY_DISCIPLINE_OFF',
  documents:        'NOTIF_REGISTRY_DOCUMENTS_OFF',
  'website-leads':  'NOTIF_REGISTRY_WEBSITE_LEADS_OFF',
  'critical-incident': 'NOTIF_REGISTRY_CRITICAL_INCIDENT_OFF',
  'store-shifts':   'NOTIF_REGISTRY_STORE_SHIFTS_OFF',
}
/** True when the dispatcher's kill-switch env var is set ('true') — i.e. the
 *  switch is ACTIVE, forcing a full revert to pre-2b legacy behavior. */
export function killSwitchActive(d: DispatcherName): boolean {
  return process.env[KILL_ENV[d]] === 'true'
}

export type DispatchGate = 'skip' | 'legacy' | 'resolve'

/** Pure: the routing decision before any DB resolution. */
export function dispatchGate(o: {
  killSwitchActive: boolean; enabled: boolean; retain: boolean; routeViaRegistry: boolean
}): DispatchGate {
  if (o.killSwitchActive) return 'legacy'      // full revert, precedes enabled
  if (!o.enabled) return 'skip'                // global per-kind mute
  if (!o.routeViaRegistry || o.retain) return 'legacy'
  return 'resolve'
}

/** The registry's email knobs for one kind, surfaced on every non-skip
 *  dispatch so the caller's email leg can gate on
 *  `channels.includes('email')` + apply the cap/throttle without a second
 *  meta read. Carried on 'legacy' too — legacy mode reverts RECIPIENT
 *  resolution only; the Settings channel toggle still applies. */
export type DispatchEmailPolicy = {
  channels: Channel[]
  emailThrottleSeconds: number | null
  emailFanoutCap: number | null
}

/** Pure: normalize a registry row into the email policy a dispatcher needs.
 *  Defensive on channels (jsonb from the DB) — a malformed value degrades to
 *  in_app-only rather than emailing. */
export function emailPolicyFromMeta(
  meta: Pick<NotificationMetaRow, 'channels' | 'email_throttle_seconds' | 'email_fanout_cap'>,
): DispatchEmailPolicy {
  return {
    channels: Array.isArray(meta.channels) ? meta.channels : ['in_app'],
    emailThrottleSeconds: meta.email_throttle_seconds ?? null,
    emailFanoutCap: meta.email_fanout_cap ?? null,
  }
}

export type DispatchResult =
  | { mode: 'skip' }
  | ({ mode: 'legacy' } & DispatchEmailPolicy)
  | ({ mode: 'registry'; recipientIds: string[] } & DispatchEmailPolicy)

/** Impure: resolve the full dispatch decision for one (source, kind). On an
 *  enabled+routed kind that resolves to zero recipients, FALL BACK to legacy
 *  (the empty-audience floor) + warn — a notice never silently vanishes. */
export async function resolveDispatch(
  source: NotificationSource, kind: string, ctx: AudienceContext, dispatcher: DispatcherName, strict = false,
): Promise<DispatchResult> {
  // strict: THROW when the registry or the recipient lookup fails, instead of falling back to a default row / an empty audience (which would
  // read as a deliberate "nobody to send to"). Only for a caller that gives its claim back on a throw (notifySupervisors registryOnly).
  const meta = strict ? await getNotificationMetaStrict(source, kind) : await getNotificationMeta(source, kind)
  const plan = planAudience(meta.audience)
  const gate = dispatchGate({
    killSwitchActive: killSwitchActive(dispatcher),
    enabled: meta.enabled, retain: plan.retain, routeViaRegistry: meta.route_via_registry,
  })
  if (gate === 'skip') return { mode: 'skip' }
  const email = emailPolicyFromMeta(meta)
  if (gate === 'legacy') return { mode: 'legacy', ...email }

  const recipientIds = await resolveAudience(plan, ctx, strict)
  if (recipientIds.length === 0) {
    console.warn('[notification-dispatch] enabled + routed but resolved 0 recipients — falling back to legacy recipients (empty-audience floor)', { dispatcher, source, kind })
    return { mode: 'legacy', ...email }
  }
  return { mode: 'registry', recipientIds, ...email }
}

/** True when an admin has globally disabled this kind in the registry.
 *  Lets a dispatcher honor `enabled` for kinds it routes the LEGACY way. */
export async function isKindDisabled(source: NotificationSource, kind: string): Promise<boolean> {
  const meta = await getNotificationMeta(source, kind)
  return !meta.enabled
}
