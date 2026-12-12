import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { REHIRE_CLEARANCE_LABEL } from '@/lib/awol/rehire-flag'

// Every non-conforming-tag label that code or SQL matches by its exact text must be a keyed (system_key) label,
// which the nct_label_guard trigger and the picker lock against rename and delete. A new exact-text consumer, or a
// re-worded demand label, turns THIS test red instead of silently zeroing a report.
const MIGRATIONS = path.join(process.cwd(), 'supabase', 'migrations')
const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()
const read = (f: string) => readFileSync(path.join(MIGRATIONS, f), 'utf8')
const unquote = (s: string) => s.replace(/''/g, "'")

function keyedLabels(): Map<string, string> {
  const optionLists = files.filter((f) => f.endsWith('_option_lists.sql'))
  expect(optionLists.length).toBeGreaterThan(0)   // glob, so a stamp re-pick does not break the test
  const sql = read(optionLists[optionLists.length - 1])
  const block = sql.match(/UPDATE public\.non_conforming_tag_labels l SET system_key = v\.k\s+FROM \(VALUES([\s\S]*?)\)\s+AS v\(k, lbl\)/)
  expect(block, 'the system_key (VALUES …) list was not found in the option-lists migration').toBeTruthy()
  const out = new Map<string, string>()
  for (const m of block![1].matchAll(/\(\s*'((?:[^']|'')*)'\s*,\s*'((?:[^']|'')*)'\s*\)/g)) out.set(unquote(m[1]), unquote(m[2]))
  return out
}

describe('NCT system labels are the labels code and SQL match by name', () => {
  const keyed = keyedLabels()

  it('the keyed list has exactly 8 entries with unique keys and unique labels', () => {
    expect(keyed.size).toBe(8)
    expect(new Set(keyed.values()).size).toBe(8)
  })

  it('REHIRE_CLEARANCE_LABEL is the rehire_clearance system label', () => {
    expect(keyed.get('rehire_clearance')).toBe(REHIRE_CLEARANCE_LABEL)
  })

  it('every label the newest compute_demand_snapshot matches by text (exactly 7) is keyed', () => {
    const defining = files.filter((f) => /FUNCTION\s+public\.compute_demand_snapshot/i.test(read(f)))
    expect(defining.length).toBeGreaterThan(0)
    const newest = defining[defining.length - 1]
    const body = read(newest)
    const literals = [...body.matchAll(/\bl\.label\s*=\s*'((?:[^']|'')*)'/g)].map((m) => unquote(m[1]))
    expect(literals, `l.label = '…' literals in ${newest}`).toHaveLength(7)
    const keyedLabelSet = new Set(keyed.values())
    for (const text of literals) expect(keyedLabelSet.has(text), `“${text}” (${newest}) is not a system label`).toBe(true)
  })
})
