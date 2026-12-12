import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  PINNED_POLICIES, HELPER_DEF, HELPER_SIGNATURE, evaluate, censusProblems, normalize, buildCatalogSql,
} from '../lib/ai-grammar-read-all-invariant.mjs'

const p = (rel: string) => fileURLToPath(new URL(rel, import.meta.url))
type Row = Record<string, unknown>

// A compliant catalog, built from the pins themselves.
const compliant = (): Row[] => [
  ...PINNED_POLICIES.map((x: Row) => ({ kind: 'policy', table: x.table, name: x.name, polcmd: x.polcmd, polpermissive: x.polpermissive, roles: x.roles, using: x.using, check: null })),
  { kind: 'helper', def: HELPER_DEF },
]
const extra = (o: Row): Row => ({ kind: 'policy', table: 'guard_uirs', name: 'zz', polcmd: 'a', polpermissive: true, roles: ['authenticated'], using: null, check: null, ...o })

describe('evaluate (#1650 read-all drift tripwire)', () => {
  it('is silent on a compliant catalog', () => {
    expect(evaluate(compliant())).toEqual([])
  })
  it('reports a tightened policy, changed roles, a changed command and a missing policy', () => {
    const tight = compliant().map((r) => (r.name === PINNED_POLICIES[0].name ? { ...r, using: `(${r.using}) AND false` } : r))
    expect(evaluate(tight).map((f: Row) => f.kind)).toEqual(['policy-definition'])
    const roles = compliant().map((r) => (r.name === PINNED_POLICIES[1].name ? { ...r, roles: ['authenticated', 'anon'] } : r))
    expect(evaluate(roles).map((f: Row) => f.kind)).toEqual(['policy-definition'])
    const cmd = compliant().map((r) => (r.name === PINNED_POLICIES[0].name ? { ...r, polcmd: '*' } : r))
    expect(evaluate(cmd).map((f: Row) => f.kind)).toEqual(['policy-definition'])
    expect(evaluate(compliant().filter((r) => r.name !== PINNED_POLICIES[0].name)).map((f: Row) => f.kind)).toEqual(['policy-missing'])
  })
  it('ignores whitespace reflow of the expression but not a changed token', () => {
    const reflow = compliant().map((r) => (r.name === PINNED_POLICIES[0].name ? { ...r, using: String(r.using).replace(/ /g, '\n  ') } : r))
    expect(evaluate(reflow)).toEqual([])
    const token = compliant().map((r) => (r.name === PINNED_POLICIES[0].name ? { ...r, using: String(r.using).replace('submitted_by', 'store_id') } : r))
    expect(token).not.toEqual(compliant())
    expect(evaluate(token)).toHaveLength(1)
  })
  it('reports RESTRICTIVE SELECT and ALL policies, a stray permissive SELECT/ALL one, and stays silent on INSERT/UPDATE ones', () => {
    for (const polcmd of ['r', '*']) {
      expect(evaluate([...compliant(), extra({ polcmd, polpermissive: false })]).map((f: Row) => f.kind)).toEqual(['restrictive-select-policy'])
      expect(evaluate([...compliant(), extra({ polcmd })]).map((f: Row) => f.kind)).toEqual(['extra-select-policy'])
    }
    for (const polcmd of ['a', 'w', 'd']) {
      expect(evaluate([...compliant(), extra({ polcmd }), extra({ polcmd, polpermissive: false })])).toEqual([])
    }
  })
  it('reports an edited or missing helper', () => {
    expect(evaluate(compliant().map((r) => (r.kind === 'helper' ? { ...r, def: 'select true' } : r))).map((f: Row) => f.kind)).toEqual(['helper-body'])
    expect(evaluate(compliant().filter((r) => r.kind !== 'helper')).map((f: Row) => f.kind)).toEqual(['helper-missing'])
  })
  it('census flags a blind read', () => {
    expect(censusProblems([])).not.toEqual([])
    expect(censusProblems(compliant())).toEqual([])
  })
  it('reads both pinned tables and the helper', () => {
    const sql = buildCatalogSql()
    expect(sql).toContain('guard_uirs')
    expect(sql).toContain('sa_critical_incidents')
    expect(sql).toContain(HELPER_SIGNATURE)
  })
})

describe('the pins match the repo (a policy rewrite must revisit the helper)', () => {
  it('pinned policy expressions equal docs/rls/policies.snapshot.json', () => {
    const snap = JSON.parse(readFileSync(p('../../docs/rls/policies.snapshot.json'), 'utf8')).policies as Row[]
    for (const pin of PINNED_POLICIES as Row[]) {
      const live = snap.find((s) => s.table === pin.table && s.name === pin.name)
      expect(live, String(pin.name)).toBeTruthy()
      expect(normalize(String(live!.using))).toBe(pin.using)
      expect([live!.cmd, live!.permissive, live!.roles]).toEqual(['SELECT', 'PERMISSIVE', pin.roles])
      expect(live!.check).toBeNull()
    }
  })
  it('the pinned helper definition is the migration text', () => {
    const mig = readFileSync(p('../../supabase/migrations/20261201100200_guard_uirs_row_scope.sql'), 'utf8')
    const body = /as \$fn\$([\s\S]*?)\$fn\$;/.exec(mig.slice(mig.lastIndexOf('create or replace function public.ai_grammar_viewer_reads_all')))![1]
    expect(normalize(HELPER_DEF)).toContain(normalize(body))
  })
})
