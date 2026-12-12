import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'

const KEY = 'orphaned-accounts'
const LABEL = 'Sign-ups without an account record'
const DRILL = '/dashboard/admin/anomalies/orphaned-accounts'
const CLASSIFICATION = 'operations' as const
// Where an admin goes to resolve one — the Manage Users / account-link surface.
const REMEDIATE = '/dashboard/admin/users'

type OrphanRow = { id: string; email: string | null; created_at: string }

/**
 * Pure helper — the detail line for an orphaned auth user (a Google sign-up that
 * never got a `profiles` row, so they're stuck on /profile-setup and cannot
 * finish login). Date-only slice is timezone-safe (no local formatting).
 */
export function describeOrphan(createdAt: string): string {
  const day = (createdAt ?? '').slice(0, 10)
  return `Signed up ${day || 'unknown date'} · no account record — cannot finish login`
}

/**
 * Orphaned-accounts anomaly. Fires when one or more authenticated users have no
 * `profiles` row — the exact failure mode of the 2026-06-18 onboarding-loop
 * incident (the signup trigger was missing after the region migration). Normally
 * zero; a non-zero count is login-blocking, so it surfaces as `danger`.
 *
 * Data comes from `admin_orphaned_auth_users()` — a SECURITY DEFINER RPC that
 * reads auth.users (not exposed to PostgREST) and self-gates to admins.
 */
export const orphanedAccountsRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    const { data, error } = await (supabase as any).rpc('admin_orphaned_auth_users')

    if (error) {
      return {
        key: KEY,
        label: LABEL,
        classification: CLASSIFICATION,
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: DRILL,
        unavailable: true,
      }
    }

    const rows = (data ?? []) as OrphanRow[]
    const items: AnomalyItem[] = rows.map((r) => ({
      id: r.id,
      name: r.email || '(no email)',
      subText: describeOrphan(r.created_at),
      href: REMEDIATE,
      severity: 'danger',
    }))

    const count = items.length
    return {
      key: KEY,
      label: LABEL,
      classification: CLASSIFICATION,
      count,
      severity: count > 0 ? 'danger' : 'ok',
      items,
      drillHref: DRILL,
    }
  },
}
