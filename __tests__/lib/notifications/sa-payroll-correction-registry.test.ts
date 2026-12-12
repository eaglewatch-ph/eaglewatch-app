import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateRegistryPatch } from '@/lib/notifications/registry-validate'
import type { AudienceTarget, Channel, Severity } from '@/lib/notifications/registry-types'

const MIGRATION = '20261014140100_sa_payroll_correction_notification_registry.sql'
const sql = readFileSync(join(process.cwd(), 'supabase/migrations', MIGRATION), 'utf8')
// Strip `--` comments so prose in the header cannot satisfy or trip an assertion.
const code = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n')

type Row = {
  source: string; key: string; label: string; description: string; topic: string
  severity: string; action_required: boolean; enabled: boolean; channels: string[]
  mandatory: boolean; audience: AudienceTarget[]; route_via_registry: boolean; added_on: string
}

// Split the VALUES list into top-level `( ... )` tuples, then each tuple into
// top-level comma-separated terms. Both honour single-quoted strings ('' escape).
function topLevel(text: string, open: string, close: string, sep: string | null): string[] {
  const out: string[] = []
  let depth = 0, inStr = false, cur = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      cur += ch
      if (ch === "'") { if (text[i + 1] === "'") { cur += "'"; i++ } else inStr = false }
      continue
    }
    if (ch === "'") { inStr = true; cur += ch; continue }
    if (open && ch === open) { if (depth++ === 0) { cur = ''; continue } }
    else if (close && ch === close) { if (--depth === 0) { out.push(cur); cur = ''; continue } }
    else if (open === '' && depth === 0 && ch === sep) { out.push(cur); cur = ''; continue }
    cur += ch
  }
  if (open === '' && cur.trim()) out.push(cur)
  return out
}

function terms(tuple: string): string[] {
  const out: string[] = []
  let depth = 0, inStr = false, cur = ''
  for (let i = 0; i < tuple.length; i++) {
    const ch = tuple[i]
    if (inStr) {
      cur += ch
      if (ch === "'") { if (tuple[i + 1] === "'") { cur += "'"; i++ } else inStr = false }
      continue
    }
    if (ch === "'") { inStr = true; cur += ch; continue }
    if (ch === '(' || ch === '[') depth++
    if (ch === ')' || ch === ']') depth--
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue }
    cur += ch
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

const str = (t: string): string => {
  const m = /^'((?:[^']|'')*)'/.exec(t)
  if (!m) throw new Error(`not a string literal: ${t}`)
  return m[1].replace(/''/g, "'")
}
const bool = (t: string): boolean => {
  if (t === 'true') return true
  if (t === 'false') return false
  throw new Error(`not a boolean: ${t}`)
}
const textArray = (t: string): string[] => {
  const m = /^array\[([\s\S]*)\](?:::text\[\])?$/i.exec(t)
  if (!m) throw new Error(`not an array literal: ${t}`)
  return terms(m[1]).map(str)
}

function parseRows(): Row[] {
  const header = /insert\s+into\s+public\.notification_registry\s*\(([^)]*)\)\s*values/i.exec(code)
  if (!header) throw new Error('no insert into public.notification_registry')
  const cols = header[1].split(',').map((c) => c.trim())
  const valuesText = code.slice(header.index + header[0].length, code.search(/on\s+conflict/i))
  return topLevel(valuesText, '(', ')', null).map((tuple) => {
    const t = terms(tuple)
    expect(t.length).toBe(cols.length)
    const v = Object.fromEntries(cols.map((c, i) => [c, t[i]]))
    return {
      source: str(v.source), key: str(v.key), label: str(v.label), description: str(v.description),
      topic: str(v.topic), severity: str(v.severity), action_required: bool(v.action_required),
      enabled: bool(v.enabled), channels: textArray(v.channels), mandatory: bool(v.mandatory),
      audience: JSON.parse(str(v.audience)) as AudienceTarget[],
      route_via_registry: bool(v.route_via_registry), added_on: str(v.added_on),
    }
  })
}

describe('SA payroll correction notification registry migration (M-2)', () => {
  const rows = parseRows()
  const find = (source: string, key: string) => rows.find((r) => r.source === source && r.key === key)

  it('seeds exactly the two kinds', () => {
    expect(rows.map((r) => `${r.source}/${r.key}`).sort()).toEqual([
      'admin/sa_payroll.correction_requested',
      'personal/sa_payroll.correction_decided',
    ])
  })

  it('both rows are enabled, registry-routed and dated 2026-10-14', () => {
    for (const r of rows) {
      expect(r.enabled, r.key).toBe(true)
      expect(r.route_via_registry, r.key).toBe(true)
      expect(r.mandatory, r.key).toBe(false)
      expect(r.channels, r.key).toEqual(['in_app', 'email'])
      expect(r.added_on, r.key).toBe('2026-10-14')
    }
  })

  it('correction_requested: admin, reviewer audience, action required', () => {
    const r = find('admin', 'sa_payroll.correction_requested')!
    expect(r).toBeDefined()
    expect(r.topic).toBe('Manpower & Manhour')
    expect(r.action_required).toBe(true)
    expect(r.audience).toEqual([
      { t: 'owner' },
      { t: 'department_manager_global' },
      { t: 'class_admin', c: 'manhour' },
      { t: 'class_manager', c: 'manhour' },
    ])
  })

  it('correction_decided: personal, subject_guard only, informational', () => {
    const r = find('personal', 'sa_payroll.correction_decided')!
    expect(r).toBeDefined()
    expect(r.topic).toBe('Arrival / Sound-off')
    expect(r.action_required).toBe(false)
    expect(r.audience).toEqual([{ t: 'subject_guard' }])
  })

  it('passes the real registry validator', () => {
    for (const r of rows) {
      const res = validateRegistryPatch({
        enabled: r.enabled, channels: r.channels as Channel[], severity: r.severity as Severity,
        mandatory: r.mandatory, topic: r.topic, label: r.label, description: r.description,
        audience: r.audience, route_via_registry: r.route_via_registry,
      })
      expect(res, r.key).toEqual({ ok: true })
    }
  })

  it('is idempotent and data only', () => {
    expect(code).toMatch(/on\s+conflict\s*\(source,\s*key\)\s*do\s+nothing/i)
    expect(code).not.toMatch(/create\s+table|alter\s+table|create\s+(or\s+replace\s+)?function/i)
  })
})
