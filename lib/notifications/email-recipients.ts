// lib/notifications/email-recipients.ts
//
// Resolve a registry kind's audience to a flat email-address list. Used by
// email-only surfaces (the website-leads crons) that keep their own
// enabled/channels gating and only need "who". Returns null when the registry
// does NOT own recipients for this kind (route flag off, retain, kill-switch,
// or resolved empty) — callers fall back to their legacy list on null.
//
// Deliberately does NOT check `enabled`: the digest borrows the instant kinds'
// audiences even when the instant alert itself is muted (spec §2).
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { getNotificationMeta, getNotificationMetaStrict } from './registry'
import { planAudience } from './audience'
import { resolveAudience } from './resolve-audience'
import { killSwitchActive, type DispatcherName } from './dispatch'
import type { NotificationSource } from './registry-types'

/** Pure: profile emails + external mailbox emails, deduped case-insensitively. */
export function mergeEmailRecipients(profileEmails: string[], externalEmails: string[]): string[] {
  const out = new Set<string>()
  for (const e of [...profileEmails, ...externalEmails]) {
    const v = (e ?? '').trim().toLowerCase()
    if (v) out.add(v)
  }
  return [...out]
}

/** `strict`: THROW when any read fails (registry, role / contextual lookup, profile emails, preferences) instead of resolving to a smaller
 *  audience, for a caller that must tell "the lookup failed" from "this address is no longer in the audience" (the email-retry worker). Off by
 *  default: every other caller keeps the fail-open behaviour. */
export async function audienceEmailsForKind(
  source: NotificationSource, kind: string, dispatcher: DispatcherName, strict = false,
): Promise<string[] | null> {
  if (killSwitchActive(dispatcher)) return null
  const meta = strict ? await getNotificationMetaStrict(source, kind) : await getNotificationMeta(source, kind)
  const plan = planAudience(meta.audience)
  if (!meta.route_via_registry || plan.retain) return null

  const ids = await resolveAudience(plan, {}, strict)
  let profileEmails: string[] = []
  if (ids.length > 0) {
    const admin = createAdminClient()
    // Honor per-user email prefs the way notifyAdmins.emailRecipients does
    // (missing pref row → default true).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const [{ data: people, error: peopleErr }, { data: prefs, error: prefsErr }] = await Promise.all([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (admin as any).from('profiles').select('id, email').in('id', ids),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (admin as any).from('user_notification_preferences').select('user_id, channel_email').in('user_id', ids),
    ])
    if (strict && (peopleErr || prefsErr)) throw new Error('audience email lookup failed')
    const prefMap = new Map<string, boolean>(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ((prefs ?? []) as any[]).map((p) => [p.user_id, p.channel_email]),
    )
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    profileEmails = ((people ?? []) as any[])
      .filter((p) => p.email && prefMap.get(p.id) !== false)
      .map((p) => p.email as string)
  }
  const emails = mergeEmailRecipients(profileEmails, plan.externalEmails)
  return emails.length > 0 ? emails : null   // empty-audience floor → legacy
}
