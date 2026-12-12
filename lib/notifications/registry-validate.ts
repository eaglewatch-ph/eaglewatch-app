// lib/notifications/registry-validate.ts
import type { AudienceTarget, Channel, Severity } from './registry-types'
import { ADMIN_CLASSIFICATIONS } from '@/lib/admin-rbac/sections'

export type RegistryPatch = Partial<{
  enabled: boolean; channels: Channel[]; severity: Severity; mandatory: boolean;
  topic: string; label: string; description: string; audience: AudienceTarget[];
  route_via_registry: boolean;
  email_throttle_seconds: number | null;
  email_fanout_cap: number | null;
  email_digest_cadence: 'daily' | 'weekly' | 'off' | null
}>

const CHANNELS = new Set<Channel>(['in_app', 'email'])
const DIGEST_CADENCES = new Set(['daily', 'weekly', 'off'])
const SEVERITIES = new Set<Severity>(['critical', 'high', 'medium', 'low'])
const TARGET_TYPES = new Set([
  'owner','department_manager_global','all_admins','class_admin','class_manager',
  'detachment_supervisor','filing_supervisor','subject_guard','coguards','filer','assignee',
  'external_emails','specific_users','retain',
])

export function validateRegistryPatch(p: RegistryPatch): { ok: true } | { ok: false; error: string } {
  if (p.channels && !p.channels.every(c => CHANNELS.has(c))) return { ok: false, error: 'Invalid channel' }
  if (p.severity && !SEVERITIES.has(p.severity)) return { ok: false, error: 'Invalid severity' }
  if (p.route_via_registry !== undefined && typeof p.route_via_registry !== 'boolean')
    return { ok: false, error: 'Invalid routing flag' }
  if (p.audience) {
    for (const t of p.audience) {
      if (!t || typeof t !== 'object' || !TARGET_TYPES.has((t as any).t)) return { ok: false, error: 'Invalid audience target' }
      if ((t as any).t === 'specific_users' && !Array.isArray((t as any).ids)) return { ok: false, error: 'specific_users needs ids[]' }
      if ((t as any).t === 'class_admin' || (t as any).t === 'class_manager') {
        if (typeof (t as any).c !== 'string') return { ok: false, error: 'classification target needs c' }
        // A classification outside ADMIN_CLASSIFICATIONS can never match a
        // profile, so the audience leg silently routes to nobody. This is how
        // 'human-resources' (a misspelling of 'hr'), 'training' and 'clients'
        // ended up in the table — admin:training.guard_stuck wrote 312 in-app
        // rows in 30 days and emailed no one. Mirrored by the DB CHECK in
        // migration 20260818220000; kept here so Settings shows a readable
        // message rather than a raw 23514.
        if (!(ADMIN_CLASSIFICATIONS as readonly string[]).includes((t as any).c))
          return { ok: false, error: `Unknown department "${String((t as any).c).slice(0, 40)}" — no one can ever match it` }
      }
      if ((t as any).t === 'external_emails') {
        const emails = (t as any).emails
        if (!Array.isArray(emails) || emails.length === 0)
          return { ok: false, error: 'external_emails needs at least one address' }
        if (emails.length > 10)
          return { ok: false, error: 'external_emails: max 10 addresses' }
        for (const e of emails)
          if (typeof e !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.trim()))
            return { ok: false, error: `Invalid email address: ${String(e).slice(0, 60)}` }
      }
    }
  }
  for (const field of ['email_throttle_seconds', 'email_fanout_cap'] as const) {
    const v = p[field]
    if (v === undefined || v === null) continue
    if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0)
      return { ok: false, error: `${field === 'email_throttle_seconds' ? 'Throttle interval' : 'Fan-out cap'} must be a positive whole number` }
  }
  if (p.email_digest_cadence !== undefined && p.email_digest_cadence !== null
      && !DIGEST_CADENCES.has(p.email_digest_cadence))
    return { ok: false, error: 'Digest cadence must be daily, weekly, or off' }
  return { ok: true }
}
