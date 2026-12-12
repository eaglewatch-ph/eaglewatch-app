// app/dashboard/admin/notifications/settings/settings-filter.test.ts
import { describe, it, expect } from 'vitest'
import type { NotificationMetaRow, Severity } from '@/lib/notifications/registry-types'
import { filterRows, groupByPriority, parseSettingsFilters, PRIORITIES, priorityCounts, sortRows, type SettingsFilters } from './settings-filter'

function row(key: string, severity: Severity, over: Partial<NotificationMetaRow> = {}): NotificationMetaRow {
  return {
    source: 'admin', key, label: key, description: '', topic: 'Training', severity,
    action_required: false, enabled: true, channels: ['in_app', 'email'], mandatory: false,
    audience: [{ t: 'owner' }], route_via_registry: false, added_on: null, ...over,
  }
}

const NO_FILTERS: SettingsFilters = { view: 'all', priority: null, dept: null, mutedOnly: false, q: '' }

describe('filterRows', () => {
  it('keeps only the chosen priority', () => {
    const rows = [row('a', 'critical'), row('b', 'low'), row('c', 'critical')]
    const out = filterRows(rows, { ...NO_FILTERS, priority: 'critical' })
    expect(out.map((r) => r.key)).toEqual(['a', 'c'])
  })

  it('searches the name and the description, ignoring case and outer spaces', () => {
    const rows = [
      row('a', 'low', { label: 'Overdue reports' }),
      row('b', 'low', { label: 'Other', description: 'Lists every OVERDUE file' }),
      row('c', 'low', { label: 'Nothing here' }),
    ]
    const f = parseSettingsFilters({ q: '  overdue ' })
    expect(filterRows(rows, f).map((r) => r.key)).toEqual(['a', 'b'])
  })
})

describe('priorityCounts', () => {
  it('applies every other filter but not the priority one', () => {
    const rows = [
      row('a', 'critical', { enabled: false }),
      row('b', 'critical'),
      row('c', 'low', { enabled: false }),
      row('d', 'medium'),
    ]
    // Muted only + priority "critical": the counts still show how many muted rows each OTHER priority has.
    const counts = priorityCounts(rows, { ...NO_FILTERS, mutedOnly: true, priority: 'critical' })
    expect(counts).toEqual({ all: 2, critical: 1, high: 0, medium: 0, low: 1 })
  })
})

describe('sortRows', () => {
  it('puts medium above low, then sorts by name', () => {
    const rows = [row('z', 'low', { label: 'Alpha' }), row('y', 'medium', { label: 'Zulu' }), row('x', 'medium', { label: 'Bravo' }), row('w', 'critical')]
    expect(sortRows(rows).map((r) => r.key)).toEqual(['w', 'x', 'y', 'z'])
  })
})

describe('parseSettingsFilters', () => {
  it('drops a priority or department that is not a real choice', () => {
    expect(parseSettingsFilters({ priority: 'urgent', dept: 'nowhere' })).toEqual(NO_FILTERS)
  })

  // Next passes a repeated ?q=a&q=b as an array; calling .trim() on it would crash the page.
  it('uses the first value when q is repeated', () => {
    expect(parseSettingsFilters({ q: ['  a ', 'b'] }).q).toBe('a')
    expect(parseSettingsFilters({ q: [] }).q).toBe('')
  })
})

describe('groupByPriority', () => {
  const rows = [
    row('a', 'medium', { topic: 'Allowance & Pay' }),
    row('b', 'low', { topic: 'Allowance & Pay' }),
    row('c', 'critical', { topic: 'DAR' }),
    row('d', 'low', { topic: 'DAR' }),
    row('e', 'high', { topic: 'Training', label: 'B' }),
    row('f', 'high', { topic: 'Training', label: 'A' }),
  ]

  // A lower-priority row listed above a higher-priority one because its topic panel sorts first.
  it('never interleaves priorities and sorts rows by name inside each panel', () => {
    const sections = groupByPriority(rows)
    const flat = sections.flatMap((s) => s.panels.flatMap((p) => p.rows))
    const rank = flat.map((r) => PRIORITIES.indexOf(r.severity))
    expect(rank).toEqual([...rank].sort((x, y) => x - y))
    expect(flat).toHaveLength(rows.length)
    for (const p of sections.flatMap((s) => s.panels)) {
      expect(p.rows.map((r) => r.key)).toEqual(sortRows(p.rows).map((r) => r.key))
    }
  })

  it('shows a topic with critical and low rows under both priorities, and skips empty priorities', () => {
    const sections = groupByPriority(rows)
    expect(sections.map((s) => s.priority)).toEqual(['critical', 'high', 'medium', 'low'])
    const topicsOf = (p: string) => sections.find((s) => s.priority === p)!.panels.map((x) => x.topic)
    expect(topicsOf('critical')).toEqual(['DAR'])
    expect(topicsOf('low')).toEqual(['Allowance & Pay', 'DAR'])
    expect(groupByPriority([row('x', 'low')]).map((s) => s.priority)).toEqual(['low'])
  })
})
