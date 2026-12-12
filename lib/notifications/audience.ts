// lib/notifications/audience.ts
import type { AudienceTarget } from './registry-types'

export type ContextualTarget =
  | 'detachment_supervisor' | 'filing_supervisor' | 'subject_guard' | 'coguards' | 'filer' | 'assignee'

export type AudiencePlan = {
  /** profiles.roles to match (super_admin / department_manager / admin). */
  roles: string[]
  /** profiles.admin_classifications to match ("X Admin"). */
  adminClassifications: string[]
  /** profiles.manager_classifications to match ("X Manager"). */
  managerClassifications: string[]
  /** explicit user ids to always include. */
  specificUserIds: string[]
  /** raw mailbox addresses (no account) — email channel only. */
  externalEmails: string[]
  /** contextual targets resolved per-event by the impure resolver (PR3+). */
  contextual: ContextualTarget[]
  /** when true, the dispatcher keeps its existing recipient logic (Phase-1 no-op). */
  retain: boolean
}

const ROLE_FOR: Record<string, string> = {
  owner: 'super_admin',
  department_manager_global: 'department_manager',
}

/** Pure: fold an audience target list into query predicates. Contextual
 *  targets are returned by name for the impure resolver to look up. */
export function planAudience(targets: AudienceTarget[]): AudiencePlan {
  const roles = new Set<string>()
  const adminCls = new Set<string>()
  const managerCls = new Set<string>()
  const specific = new Set<string>()
  const external = new Set<string>()
  const contextual = new Set<ContextualTarget>()
  let retain = false

  for (const t of targets) {
    switch (t.t) {
      case 'owner':
      case 'department_manager_global':
        roles.add(ROLE_FOR[t.t]); break
      // admin-literal-ok: kept for the admin-role retirement's R2 recipient-parity step (owner ruling 2026-10-08)
      case 'all_admins': roles.add('admin'); break
      case 'class_admin':   adminCls.add(t.c); break
      case 'class_manager': managerCls.add(t.c); break
      case 'specific_users': for (const id of t.ids ?? []) specific.add(id); break
      case 'external_emails':
        for (const e of t.emails ?? []) {
          const v = e.trim().toLowerCase()
          if (v) external.add(v)
        }
        break
      case 'detachment_supervisor':
      case 'filing_supervisor':
      case 'subject_guard':
      case 'coguards':
      case 'filer':
      case 'assignee':
        contextual.add(t.t); break
      case 'retain': retain = true; break
    }
  }

  return {
    roles: [...roles],
    adminClassifications: [...adminCls],
    managerClassifications: [...managerCls],
    specificUserIds: [...specific],
    externalEmails: [...external],
    contextual: [...contextual],
    retain,
  }
}
