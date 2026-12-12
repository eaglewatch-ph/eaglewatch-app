// Pure per-cron audience presets + channel parser for cron-health alerts. No
// server-only deps so the settings UI + action + tests can import freely.
import type { AudienceTarget, Channel } from '@/lib/notifications/registry-types'

/** Curated audience presets for routing a specific cron's alert EMAIL to a group.
 *  Every preset includes `owner` so an alert never resolves to nobody. Keyed on
 *  the real AdminClassification axis (lib/admin-rbac/sections.ts) — NOT section
 *  keys. `default` mirrors the registry default (owner + dept managers). */
export const CRON_AUDIENCE_PRESETS = {
  default: [{ t: 'owner' }, { t: 'department_manager_global' }],
  owner_only: [{ t: 'owner' }],
  deployment: [{ t: 'class_admin', c: 'deployment' }, { t: 'owner' }],
  discipline: [{ t: 'class_admin', c: 'discipline' }, { t: 'owner' }],
  manhour: [{ t: 'class_admin', c: 'manhour' }, { t: 'owner' }],
  accounting: [{ t: 'class_admin', c: 'accounting' }, { t: 'owner' }],
  materials: [{ t: 'class_admin', c: 'materials' }, { t: 'owner' }],
  operations: [{ t: 'class_admin', c: 'operations' }, { t: 'owner' }],
  medical: [{ t: 'class_admin', c: 'medical' }, { t: 'owner' }],
  hr: [{ t: 'class_admin', c: 'hr' }, { t: 'owner' }],
  'website-leads': [{ t: 'class_admin', c: 'website-leads' }, { t: 'owner' }],
} satisfies Record<string, AudienceTarget[]>

export type CronAudiencePreset = keyof typeof CRON_AUDIENCE_PRESETS

/** Preset keys the UI offers (excludes `default` — the UI's "Default" option is
 *  the UNSET state, which falls back to the registry audience). */
export const CRON_AUDIENCE_PRESET_KEYS = Object.keys(CRON_AUDIENCE_PRESETS).filter(
  (k) => k !== 'default',
) as CronAudiencePreset[]

/** Human labels for the dropdown. "Email:" is deliberate — the audience narrows
 *  only who gets the EMAIL; the in-app row is broadcast to all admins. */
export const CRON_AUDIENCE_PRESET_LABELS: Record<CronAudiencePreset, string> = {
  default: 'Default — owner + department managers',
  owner_only: 'Email: owner only',
  deployment: 'Email: Deployment admins + owner',
  discipline: 'Email: Discipline admins + owner',
  manhour: 'Email: Manhour admins + owner',
  accounting: 'Email: Accounting admins + owner',
  materials: 'Email: Materials admins + owner',
  operations: 'Email: Operations admins + owner',
  medical: 'Email: Medical admins + owner',
  hr: 'Email: HR admins + owner',
  'website-leads': 'Email: Website Leads admins + owner',
}

export function isCronAudiencePreset(v: string | null | undefined): v is CronAudiencePreset {
  return v != null && Object.prototype.hasOwnProperty.call(CRON_AUDIENCE_PRESETS, v)
}

/** Preset key → audience targets, or undefined when unset/unknown (⇒ registry
 *  default). `default` resolves to its explicit targets (same as the registry). */
export function audienceTargetsForPreset(v: string | null | undefined): AudienceTarget[] | undefined {
  if (!isCronAudiencePreset(v)) return undefined
  // `satisfies` already narrows each preset's elements to AudienceTarget, so
  // indexing with a CronAudiencePreset types as AudienceTarget[] — no cast.
  return CRON_AUDIENCE_PRESETS[v]
}

const VALID_CHANNELS: Channel[] = ['in_app', 'email']

/** Parse a stored channels override into a restrictChannels array, or undefined
 *  when unset/blank/all-invalid (⇒ registry default = both). Deduped + canonically
 *  ordered (in_app before email). Maps directly to notifyAdmins' restrictChannels. */
export function parseChannels(raw: string | null | undefined): Channel[] | undefined {
  if (!raw) return undefined
  const parts = raw.split(',').map((s) => s.trim())
  const valid = new Set(parts.filter((p): p is Channel => (VALID_CHANNELS as string[]).includes(p)))
  if (valid.size === 0) return undefined
  return VALID_CHANNELS.filter((c) => valid.has(c))
}
