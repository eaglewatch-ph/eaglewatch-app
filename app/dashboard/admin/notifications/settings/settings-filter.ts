// app/dashboard/admin/notifications/settings/settings-filter.ts
//
// Pure filter / sort / count rules for the Notification rules page. The page reads the URL params, builds a
// SettingsFilters with parseSettingsFilters, and everything the list and the Priority counts show comes from here.
import { ASSIGNABLE_DEPARTMENTS, type AdminClassification } from '@/lib/admin-rbac/sections'
import { audienceMatchesDepartment } from '@/lib/notifications/department-filter'
import { DIGEST_KEYS } from '@/lib/notifications/email-controls-meta'
import type { NotificationMetaRow, Severity } from '@/lib/notifications/registry-types'

export type SettingsView = 'all' | 'email' | 'digests'

/** Highest first: the order rows sort in and the Priority filter lists its choices. */
export const PRIORITIES: readonly Severity[] = ['critical', 'high', 'medium', 'low']

export type SettingsFilters = {
  view: SettingsView
  priority: Severity | null
  dept: AdminClassification | null
  mutedOnly: boolean
  /** Trimmed search text; '' = no search. */
  q: string
}

export type SettingsSearchParams = {
  view?: string
  priority?: string
  dept?: string
  status?: string
  /** Next hands a repeated param (?q=a&q=b) over as an array; the first value is used. */
  q?: string | string[]
}

export function parseSettingsFilters(sp: SettingsSearchParams): SettingsFilters {
  return {
    view: sp.view === 'email' ? 'email' : sp.view === 'digests' ? 'digests' : 'all',
    priority: sp.priority && (PRIORITIES as readonly string[]).includes(sp.priority) ? (sp.priority as Severity) : null,
    dept: sp.dept && (ASSIGNABLE_DEPARTMENTS as readonly string[]).includes(sp.dept) ? (sp.dept as AdminClassification) : null,
    mutedOnly: sp.status === 'muted',
    q: (Array.isArray(sp.q) ? sp.q[0] ?? '' : sp.q ?? '').trim(),
  }
}

export function hasActiveFilters(f: SettingsFilters): boolean {
  return f.view !== 'all' || f.priority !== null || f.dept !== null || f.mutedOnly || f.q !== ''
}

function matches(r: NotificationMetaRow, f: SettingsFilters, skipPriority: boolean): boolean {
  if (f.view === 'email' && !r.channels.includes('email')) return false
  if (f.view === 'digests' && !DIGEST_KEYS.has(`${r.source}:${r.key}`)) return false
  if (!skipPriority && f.priority && r.severity !== f.priority) return false
  if (f.dept && !audienceMatchesDepartment(r.audience, f.dept)) return false
  if (f.mutedOnly && r.enabled) return false
  if (f.q) {
    const needle = f.q.toLowerCase()
    if (!r.label.toLowerCase().includes(needle) && !(r.description ?? '').toLowerCase().includes(needle)) return false
  }
  return true
}

export function filterRows(rows: NotificationMetaRow[], f: SettingsFilters): NotificationMetaRow[] {
  return rows.filter((r) => matches(r, f, false))
}

/** How many rows each priority choice would show. Every OTHER active filter applies; the priority filter itself does not. */
export function priorityCounts(rows: NotificationMetaRow[], f: SettingsFilters): { all: number } & Record<Severity, number> {
  const counts = { all: 0, critical: 0, high: 0, medium: 0, low: 0 }
  for (const r of rows) {
    if (!matches(r, f, true)) continue
    counts.all += 1
    counts[r.severity] += 1
  }
  return counts
}

/** Priority rank (critical first), then label, then key so the order is stable. A new copy; the input is untouched. */
export function sortRows(rows: NotificationMetaRow[]): NotificationMetaRow[] {
  const rank = (s: Severity) => PRIORITIES.indexOf(s)
  return [...rows].sort((a, b) =>
    rank(a.severity) - rank(b.severity)
    || a.label.localeCompare(b.label)
    || a.key.localeCompare(b.key),
  )
}

export type SettingsPanel = { source: NotificationMetaRow['source']; topic: string; rows: NotificationMetaRow[] }
export type SettingsSection = { priority: Severity; panels: SettingsPanel[] }

/**
 * The page's layout: one section per priority, highest first (empty ones left out). Inside a section, one panel per
 * source / topic that has rows of that priority, in the order the rows arrived in; a panel's rows are sorted by name.
 * A topic holding rows of two priorities therefore shows up under both.
 */
export function groupByPriority(rows: NotificationMetaRow[]): SettingsSection[] {
  const sections: SettingsSection[] = []
  for (const priority of PRIORITIES) {
    const panels = new Map<string, SettingsPanel>()
    for (const r of rows) {
      if (r.severity !== priority) continue
      const id = `${r.source}|${r.topic}`
      const p = panels.get(id) ?? { source: r.source, topic: r.topic, rows: [] }
      p.rows.push(r)
      panels.set(id, p)
    }
    if (panels.size === 0) continue
    sections.push({ priority, panels: [...panels.values()].map((p) => ({ ...p, rows: sortRows(p.rows) })) })
  }
  return sections
}
