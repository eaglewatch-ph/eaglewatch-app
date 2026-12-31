// scripts/__tests__/rls-b3a-batch.test.ts
// Pins for admin-tier batch B3a (46 policies on 23 tables, 8 units, 3 hand overrides): the generated files are current, the stage-b dump
// and the committed snapshot / baseline moved by exactly the 46 policies, every unit has one generated preflight script.
import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b3a from '../rls-admin-tier/batches/b3a.mjs'
import b2 from '../rls-admin-tier/batches/b2.mjs'
import { planBatch, renderFiles, diffPolicySets, diffFunctionSets, main } from '../rls-admin-tier/generate-batch.mjs'
import { assertionSql, unitRows, preflightSql, main as preflightMain } from '../rls-admin-tier/preflight.mjs'
import { changedRows } from '../rls-admin-tier/preflight-lib.mjs'
import { templateProblems } from '../rls-admin-tier/check-unit-template.mjs'

const read = (f: string) => { const d = JSON.parse(readFileSync(f, 'utf8')); return typeof d.dump === 'string' ? JSON.parse(d.dump) : d }
const prod = read('docs/rls/batches/b3a.prod.json')
const stageB = read('docs/rls/batches/b3a.stage-b.json')
const before = JSON.parse(readFileSync('docs/rls/batches/b3a.baseline-before.json', 'utf8'))
const snapshot = JSON.parse(readFileSync('docs/rls/policies.snapshot.json', 'utf8'))
const baseline = JSON.parse(readFileSync('docs/rls/admin-tier-baseline.json', 'utf8'))
const tables = [...new Set(b3a.units.flatMap((u: { tables: string[] }) => u.tables))] as string[]
const plan = planBatch(b3a, prod, before)
const key = (p: { table: string; name: string }) => `${p.table}|${p.name}`
// A later migration that rewrites a policy on a B3a table adds it here with its migration stamp (the snapshot moves, stage-b never does).
const LATER_REWRITES: Record<string, string> = {
  'public.dar_supervisor_coverage.dar_cov_update': '20270117120400 (#2697)',
  'public.dar_supervisor_coverage.dar_cov_write': '20270117120400 (#2697)',
  'public.beyond_12_hours.beyond_12: read own or higher': '20270120140000 (#2300)',
  'public.non_conforming_tags.nct: authenticated read': '20270406100000',
}
const rewritten = plan.units.flatMap((u: { ddl: { table: string; name: string }[] }) => u.ddl.map(key)).sort()

describe('B3a generated files are current (never hand-edited)', () => {
  it('the plan has no problems: 46 policies on 23 tables in 8 units, no A unit', () => {
    expect(plan.problems).toEqual([])
    expect(before.policies).toHaveLength(46)
    expect(tables).toHaveLength(23)
    expect(b3a.units).toHaveLength(8)
    expect(rewritten).toHaveLength(46)
    expect(b3a.units.some((u: object) => 'active' in u)).toBe(false)
  })
  it('regenerating from the committed dump reproduces every unit file and the restore runbook byte for byte', () => {
    const files = renderFiles(b3a, plan, prod) as Record<string, string>
    expect(Object.keys(files)).toHaveLength(9)
    for (const [file, text] of Object.entries(files)) expect(readFileSync(file, 'utf8')).toBe(text)
  })
  it('every unit file and the restore runbook pass the T1 template check', () => {
    for (const f of [...b3a.units.map((u: { stamp: string; slug: string }) => `supabase/migrations/${u.stamp}_${u.slug}.sql`), 'docs/runbooks/2026-11-17-rls-b3a-restore.sql']) {
      expect(templateProblems(readFileSync(f, 'utf8'), f)).toEqual([])
    }
  })
})

describe('B3a stage dumps and the committed policy files', () => {
  it('stage-b differs from prod on exactly the 46 rewritten policies and no function', () => {
    const d = diffPolicySets(prod.policies, stageB.policies, tables) as string[]
    expect(d).toHaveLength(46)
    expect(d.every((x) => x.startsWith('changed public.'))).toBe(true)
    expect(d.map((x) => x.replace('changed public.', '')).sort()).toEqual(rewritten.map((k: string) => k.replace('|', '.')).sort())
    expect(diffFunctionSets(prod.functions, stageB.functions, b3a.functions)).toEqual([])
  })
  it('stage-b equals the committed policy snapshot on the 23 tables, except the named later rewrites (the snapshot is the after-B3a replay)', () => {
    expect(diffPolicySets(stageB.policies, snapshot.policies, tables)).toEqual(Object.keys(LATER_REWRITES).map((k) => `changed ${k}`).sort())
  })
  it('the baseline lost exactly the 46 policies of this batch and gained none', () => {
    const k = (e: { schema: string; table: string; name: string; cmd: string; kind: string }) => `${e.schema}|${e.table}|${e.name}|${e.cmd}|${e.kind}`
    const now = new Set(baseline.policies.map(k))
    expect(before.policies.every((e: never) => !now.has(k(e)))).toBe(true)
    expect(baseline.policies.filter((e: { table: string; schema: string }) => e.schema === 'public' && tables.includes(e.table))).toEqual([])
  })
  it('the stage dump carries the four realtime tables the smoke covers', () => {
    expect(stageB.realtime).toEqual(['dar_entries', 'dar_supervisor_coverage', 'non_conforming_tags', 'sa_soundoffs'])
    expect(plan.realtime).toEqual(stageB.realtime)
  })
  it('the CLI --unit-state needs no stage-a for a batch without an A unit: prod = all not applied, stage-b = all applied', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b3aus-'))
    const out: string[] = []
    const log = vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')) })
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const [d, state] of [[prod, 'not applied'], [stageB, 'applied']] as const) {
        const file = join(dir, `${state.replace(' ', '-')}.json`)
        writeFileSync(file, JSON.stringify(d))
        out.length = 0
        expect(await main(['b3a', '--prod-json=docs/rls/batches/b3a.prod.json', `--unit-state=${file}`])).toBe(0)
        expect(out.filter((l) => /^U\d: /.test(l)).map((l) => l.replace(/ \(pending:.*$/, ''))).toEqual(b3a.units.map((u: { label: string }) => `${u.label}: ${state}`))
      }
    } finally { log.mockRestore(); err.mockRestore() }
  })
})

describe('B3a deparse preflight scripts (plan F6): one per unit, generated from stage-b', () => {
  it('every unit has expected rows for exactly the policies it rewrites, taken from stage-b', () => {
    for (const u of b3a.units as { label: string }[]) {
      const { unit, rows } = unitRows(plan, stageB, u.label)
      expect(rows.map(key).sort()).toEqual(unit.ddl.map(key).sort())
      expect(changedRows(prod, stageB, unit.tables)).toEqual(rows) // the arms' derivation (no plan) equals the CLI's
      const sql = preflightSql(readFileSync(unit.file, 'utf8'), rows, `b3a ${u.label}`)
      expect(sql).toContain('DRY-RUN-OK')
      expect(sql.match(/deparse mismatch:/g)).toHaveLength(rows.length)
    }
  })
  it('the assertion collapses whitespace in SQL like the restore pins do, and raises for an absent policy', () => {
    const sql = assertionSql([{ table: 't', name: 'p', using: '(a\n  AND b)', check: null }])
    expect(sql).toContain("regexp_replace(coalesce(qual, ''), '\\s+', ' ', 'g')")
    expect(sql).toContain("'(a AND b) | '")
    expect(sql).toContain("RAISE EXCEPTION 'deparse mismatch: t.p'")
  })
  it('an A unit is asserted against stage-a, not stage-b: a correct apply of B2 A2 must not raise deparse mismatch', async () => {
    const b2Plan = planBatch(b2, read('docs/rls/batches/b2.prod.json'), JSON.parse(readFileSync('docs/rls/batches/b2.baseline-before.json', 'utf8')))
    const stageA = unitRows(b2Plan, read('docs/rls/batches/b2.stage-a.json'), 'A2').rows
    const wrongStageB = unitRows(b2Plan, read('docs/rls/batches/b2.stage-b.json'), 'A2').rows
    expect(assertionSql(wrongStageB)).not.toBe(assertionSql(stageA)) // the A gates are what stage-b lacks
    let out = ''
    const w = vi.spyOn(process.stdout, 'write').mockImplementation((c: string | Uint8Array) => { out += String(c); return true })
    try { expect(await preflightMain(['b2', '--unit=A2'])).toBe(0) } finally { w.mockRestore() }
    expect(out).toContain(assertionSql(stageA))
  })
})
