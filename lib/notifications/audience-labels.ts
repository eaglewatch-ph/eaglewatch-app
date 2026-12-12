// lib/notifications/audience-labels.ts
import { ADMIN_CLASSIFICATIONS, classificationLabel } from '@/lib/admin-rbac/sections'
import type { AudienceTarget, NotificationSource } from './registry-types'

export function audienceLabel(t: AudienceTarget): string {
  switch (t.t) {
    case 'owner': return 'Owner'
    case 'department_manager_global': return 'Department Manager (all)'
    case 'all_admins': return 'All admins'
    case 'class_admin': return `${classificationLabel(t.c)} Admin`
    case 'class_manager': return `${classificationLabel(t.c)} Manager`
    case 'detachment_supervisor': return 'Detachment supervisor'
    case 'filing_supervisor': return 'Supervisor who filed'
    case 'subject_guard': return 'Guard / requester'
    case 'coguards': return 'Co-guards'
    case 'filer': return 'Filer'
    case 'assignee': return 'Assignee'
    case 'external_emails': {
      const n = t.emails?.length ?? 0
      return `${n} external ${n === 1 ? 'email' : 'emails'}`
    }
    case 'specific_users': {
      // `ids` is required by the type, but a seed/import can bypass
      // validateRegistryPatch and store a target with no ids[]. Tolerate it so
      // one malformed target can't error-boundary the whole settings page.
      const n = t.ids?.length ?? 0
      return `${n} specific ${n === 1 ? 'person' : 'people'}`
    }
    case 'retain': return 'Keep current recipients'
  }
}

/** The toggleable options shown in the audience editor for a source. */
export function paletteForSource(source: NotificationSource): AudienceTarget[] {
  const roleTargets: AudienceTarget[] = [
    { t: 'owner' }, { t: 'department_manager_global' }, { t: 'all_admins' },
    ...ADMIN_CLASSIFICATIONS.map((c): AudienceTarget => ({ t: 'class_admin', c })),
    ...ADMIN_CLASSIFICATIONS.map((c): AudienceTarget => ({ t: 'class_manager', c })),
  ]
  if (source === 'admin') return roleTargets
  return [
    ...roleTargets,
    { t: 'detachment_supervisor' }, { t: 'filing_supervisor' },
    { t: 'subject_guard' }, { t: 'coguards' }, { t: 'filer' }, { t: 'assignee' },
  ]
}

/** Stable identity string for a target (for checkbox keys + set membership). */
export function targetId(t: AudienceTarget): string {
  return t.t === 'class_admin' || t.t === 'class_manager' ? `${t.t}:${t.c}` : t.t
}
