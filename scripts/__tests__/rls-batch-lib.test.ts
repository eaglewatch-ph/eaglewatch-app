// scripts/__tests__/rls-batch-lib.test.ts
import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import {
  TIER, ACTIVE, norm, collapseWsLikeSql, rewriteAdminAtoms, hasResidualAdmin, validateAfter, policyDdl, unitSql, restoreSection, catalogSql,
} from '../rls-admin-tier/batch-lib.mjs'
import { templateProblems } from '../rls-admin-tier/check-unit-template.mjs'

const UID = '( SELECT auth.uid() AS uid)'
const MYROLES = `( SELECT profiles.roles\n   FROM profiles\n  WHERE (profiles.id = ${UID}))`
const ACT = '( SELECT is_active_user() AS is_active_user)'
const wrapped = (l: string) => `( SELECT (EXISTS ( SELECT 1\n           FROM profiles p\n          WHERE ((p.id = ${UID}) AND (p.roles && ARRAY[${l}])))) AS "exists")`
const bare = (l: string) => `(EXISTS ( SELECT 1\n   FROM profiles p\n  WHERE ((p.id = ${UID}) AND (p.roles && ARRAY[${l}]))))`

describe('rewriteAdminAtoms (deparsed prod shapes, B1+B2)', () => {
  it.each([
    ['myroles @> admin', `(${ACT} AND (${MYROLES} @> ARRAY['admin'::text]))`, `(${ACT} AND ${TIER})`],
    ['myroles && admin only', `(${MYROLES} && ARRAY['admin'::text])`, TIER],
    ['myroles && mixed set keeps the rest', `(${ACT} AND (${MYROLES} && ARRAY['sa'::text, 'supervisor'::text, 'admin'::text]))`,
      `(${ACT} AND (${TIER} OR (${norm(MYROLES)} && ARRAY['sa'::text, 'supervisor'::text])))`],
    ['wrapped exists, admin only', `(${ACT} AND ${wrapped(`'admin'::text`)})`, `(${ACT} AND ${TIER})`],
    ['wrapped exists, admin + supervisor', `(${ACT} AND ${wrapped(`'admin'::text, 'supervisor'::text`)})`,
      `(${ACT} AND (${TIER} OR ${norm(wrapped(`'supervisor'::text`))}))`],
    ['wrapped exists, admin + discipline_officer', wrapped(`'admin'::text, 'discipline_officer'::text`),
      `(${TIER} OR ${norm(wrapped(`'discipline_officer'::text`))})`],
    ['bare exists, admin only', `(${ACT} AND ${bare(`'admin'::text`)})`, `(${ACT} AND ${TIER})`],
    ['exists on profiles @> admin (no alias)',
      `(EXISTS ( SELECT 1\n   FROM profiles\n  WHERE ((profiles.id = ${UID}) AND (profiles.roles @> ARRAY['admin'::text]))))`, TIER],
  ])('%s', (_name, before, after) => {
    const r = rewriteAdminAtoms(before)
    expect(r.text).toBe(norm(after))
    expect(r.atoms.length).toBeGreaterThan(0)
    expect(hasResidualAdmin(r.text)).toBe(false)
  })

  it('leaves a list without admin untouched (no atom recorded)', () => {
    const t = `(${ACT} AND ${bare(`'supervisor'::text`)})`
    expect(rewriteAdminAtoms(t)).toEqual({ text: norm(t), atoms: [] })
  })

  it('leaves an @> list without admin untouched (no atom recorded)', () => {
    const t = `(${ACT} AND (${MYROLES} @> ARRAY['supervisor'::text, 'sa'::text]))`
    expect(rewriteAdminAtoms(t)).toEqual({ text: norm(t), atoms: [] })
  })

  it('refuses a mixed contains-all list in the exists-on-profiles shape too', () => {
    const t = `(EXISTS ( SELECT 1\n   FROM profiles\n  WHERE ((profiles.id = ${UID}) AND (profiles.roles @> ARRAY['admin'::text, 'supervisor'::text]))))`
    expect(() => rewriteAdminAtoms(t)).toThrow(/contains-all/)
  })

  it('refuses a contains-all list that holds admin and something else', () => {
    expect(() => rewriteAdminAtoms(`(${MYROLES} @> ARRAY['admin'::text, 'sa'::text])`)).toThrow(/contains-all/)
  })

  it('does not rewrite is_admin() unless asked (A units only)', () => {
    const t = '( SELECT is_admin() AS is_admin)'
    expect(rewriteAdminAtoms(t).text).toBe(t)
    expect(rewriteAdminAtoms(t, { isAdmin: true }).text).toBe(TIER)
  })

  it('refuses residual admin: the correlated disciplinary shape is not a recognised atom', () => {
    const t = `(${ACT} AND (EXISTS ( SELECT 1 FROM profiles p WHERE ((p.id = ${UID}) AND ((p.roles && ARRAY['admin'::text]) OR ((p.roles && ARRAY['supervisor'::text]) AND (disciplinary_records.issued_by = ${UID})))))))`
    const r = rewriteAdminAtoms(t)
    expect(hasResidualAdmin(r.text)).toBe(true)
  })

  it('keeps a single-quoted literal byte-for-byte while rewriting the admin atom beside it (Codex P2)', () => {
    const t = `(${ACT} AND (${MYROLES} @> ARRAY['admin'::text]) AND (note = 'two  spaces\n and  a newline'::text))`
    const r = rewriteAdminAtoms(t)
    expect(r.atoms.length).toBe(1)
    expect(r.text).toContain("'two  spaces\n and  a newline'::text")
    expect(r.text).toContain(TIER)
  })

  it('keeps a double-quoted identifier and a doubled-quote escape byte-for-byte', () => {
    const t = `(${MYROLES} && ARRAY['admin'::text]) AND ("quoted  ident" = 'it''s  fine'::text)`
    const r = rewriteAdminAtoms(t)
    expect(r.text).toContain('"quoted  ident"')
    expect(r.text).toContain("'it''s  fine'::text")
  })

  it('passes null through (a policy without WITH CHECK)', () => {
    expect(rewriteAdminAtoms(null)).toEqual({ text: null, atoms: [] })
  })
})

// B2 shapes (exact deparse, newlines kept; the engine collapses whitespace).
const anyAdmin = (r = 'admin') => `(EXISTS ( SELECT 1\n   FROM profiles\n  WHERE ((profiles.id = ${UID}) AND ('${r}'::text = ANY (profiles.roles)))))`
const profAnd = (op: string, l: string) => `(EXISTS ( SELECT 1\n   FROM profiles\n  WHERE ((profiles.id = ${UID}) AND (profiles.roles ${op} ARRAY[${l}]))))`
const myP = (op: string, l: string) => `(( SELECT p.roles\n   FROM profiles p\n  WHERE (p.id = ${UID})) ${op} ARRAY[${l}])`
const bareOp = (op: string, l: string) => `(EXISTS ( SELECT 1\n   FROM profiles p\n  WHERE ((p.id = ${UID}) AND (p.roles ${op} ARRAY[${l}]))))`
const SCOPED_ADMIN = bareOp('@>', "'admin'::text")
const SCOPED_READ = `(${ACT} AND (${SCOPED_ADMIN} OR (filing_supervisor_id = ${UID}) OR (EXISTS ( SELECT 1\n   FROM (detachment_supervisors ds\n     JOIN employees e ON ((e.id = ds.employee_id)))\n  WHERE ((ds.detachment_id = guard_requests.detachment_id) AND ((e.user_id = ${UID}) OR (e.linked_user_ids @> ARRAY[${UID}]))))) OR (EXISTS ( SELECT 1\n   FROM employees e\n  WHERE ((e.id = guard_requests.subject_guard_id) AND ((e.user_id = ${UID}) OR (e.linked_user_ids @> ARRAY[${UID}])))))))`
const SA_INSERT = `(${ACT} AND (requested_by = ${UID}) AND (${anyAdmin()} OR (EXISTS ( SELECT 1\n   FROM (((detachment_supervisors ds\n     JOIN employees e ON ((e.id = ds.employee_id)))\n     JOIN detachments asg_d ON ((asg_d.id = ds.detachment_id)))\n     JOIN detachments tgt_d ON ((tgt_d.id = detachment_shift_change_requests.detachment_id)))\n  WHERE ((ds."position" = 'Security Assistant'::text) AND ((e.user_id = ${UID}) OR (${UID} = ANY (e.linked_user_ids))) AND (asg_d.client_id = tgt_d.client_id)))) OR (EXISTS ( SELECT 1\n   FROM detachments hd\n  WHERE ((hd.id = detachment_shift_change_requests.detachment_id) AND (hd.client_id IN ( SELECT sa_head_client_ids() AS sa_head_client_ids)))))))`

describe('rewriteAdminAtoms (B2 rules)', () => {
  it('rewrites the = ANY admin atom (exists-profiles-any) to the tier', () => {
    const r = rewriteAdminAtoms(`(${ACT} AND ${anyAdmin()})`)
    expect(r.text).toBe(norm(`(${ACT} AND ${TIER})`))
    expect(r.atoms).toEqual([{ rule: 'exists-profiles-any', roles: ['admin'] }])
  })
  it("leaves 'supervisor'::text = ANY untouched", () => {
    const t = `(${ACT} AND ${anyAdmin('supervisor')})`
    expect(rewriteAdminAtoms(t)).toEqual({ text: norm(t), atoms: [] })
  })
  it("refuses the OR'd = ANY triplet as residual admin (kpi_daily shape)", () => {
    const t = `(${ACT} AND (EXISTS ( SELECT 1\n   FROM profiles\n  WHERE ((profiles.id = ${UID}) AND (('admin'::text = ANY (profiles.roles)) OR ('super_admin'::text = ANY (profiles.roles)) OR ('department_manager'::text = ANY (profiles.roles))))\n LIMIT 1)))`
    const out = rewriteAdminAtoms(t)
    expect(out.atoms).toEqual([])
    expect(hasResidualAdmin(out.text)).toBe(true)
  })
  it('rewrites unaliased profiles && [admin, supervisor] keeping the supervisor arm', () => {
    const r = rewriteAdminAtoms(profAnd('&&', "'admin'::text, 'supervisor'::text"))
    expect(r.text).toBe(`(${TIER} OR (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = ${UID}) AND (profiles.roles && ARRAY['supervisor'::text])))))`)
    expect(r.atoms[0].rule).toBe('exists-profiles')
  })
  it('rewrites the p-aliased roles subselect @> [admin] (doc201 shape)', () => {
    const r = rewriteAdminAtoms(`(${ACT} AND ${myP('@>', "'admin'::text")})`)
    expect(r.text).toBe(norm(`(${ACT} AND ${TIER})`))
    expect(r.atoms[0].rule).toBe('myroles-p')
  })
  it('rewrites a p-aliased roles subselect && [admin, supervisor] keeping the supervisor arm', () => {
    const r = rewriteAdminAtoms(myP('&&', "'admin'::text, 'supervisor'::text"))
    expect(r.text).toBe(norm(`(${TIER} OR ${myP('&&', "'supervisor'::text")})`))
  })
  it('rewrites a p-aliased bare EXISTS with @> [admin] (guard_request_access_log)', () => {
    const r = rewriteAdminAtoms(`(${ACT} AND ${bareOp('@>', "'admin'::text")})`)
    expect(r.text).toBe(norm(`(${ACT} AND ${TIER})`))
  })
  it('refuses p-aliased EXISTS @> [admin, supervisor] (contains-all)', () => {
    expect(() => rewriteAdminAtoms(bareOp('@>', "'admin'::text, 'supervisor'::text"))).toThrow(/contains-all/)
  })
  it('rewrites only the atom inside a four-branch OR (guard_requests.scoped_read)', () => {
    const r = rewriteAdminAtoms(SCOPED_READ)
    expect(r.atoms).toHaveLength(1)
    expect(r.text).toBe(norm(SCOPED_READ).replace(norm(SCOPED_ADMIN), TIER))
    expect(r.text).toContain('filing_supervisor_id')
    expect(r.text).toContain('e.linked_user_ids @> ARRAY[( SELECT auth.uid() AS uid)]')
  })
  it('rewrites only the = ANY atom in sa_or_admin_insert (SA join and sa_head_client_ids() branches byte-identical)', () => {
    const r = rewriteAdminAtoms(SA_INSERT)
    expect(r.atoms).toEqual([{ rule: 'exists-profiles-any', roles: ['admin'] }])
    expect(r.text).toBe(norm(SA_INSERT).replace(norm(anyAdmin()), TIER))
    expect(r.text).toContain('sa_head_client_ids()')
    expect(r.text).toContain("ds.\"position\" = 'Security Assistant'::text")
  })
  it("hasResidualAdmin flags '{admin}'::text[] and '{supervisor,admin}'::text[], not '{administrator}'::text[]", () => {
    expect(hasResidualAdmin("(x @> '{admin}'::text[])")).toBe(true)
    expect(hasResidualAdmin("(x && '{supervisor,admin}'::text[])")).toBe(true)
    expect(hasResidualAdmin("(x @> '{administrator}'::text[])")).toBe(false)
  })
})

describe('rewriteAdminAtoms (positive-context guard)', () => {
  const A = anyAdmin()
  it.each([
    ['NOT', `(NOT ${A})`],
    ['CASE', `(CASE WHEN ${A} THEN true ELSE false END)`],
    ['COALESCE(', `COALESCE(${A}, false)`],
    ['NULLIF(', `NULLIF(${A}, false)`],
    ['IS NULL after the atom', `(${A} IS NULL)`],
    ['IS DISTINCT FROM', `(${A} IS DISTINCT FROM true)`],
    ['= false', `(${A} = false)`],
    ['f(atom)', `(f(${A}) AND x)`],
    ['NOT IN elsewhere in the policy', `((x NOT IN (1, 2)) AND ${A})`],
    ['atom IS NOT NULL (the neighbour is IS)', `(${A} IS NOT NULL)`],
    ['IS TRUE', `(${A} IS TRUE)`],
    ['<> true elsewhere in the policy', `(${A} AND (flag <> true))`],
    ['true = atom', `(true = ${A})`],
    ['x IN (atom)', `(x IN (${A}))`],
    ['lower-case not', `(not ${A})`],
  ])('refuses an atom under %s', (_n, t) => {
    expect(() => rewriteAdminAtoms(t as string)).toThrow(/non-positive context/)
  })
  it('refuses the myroles scalar atom in a non-positive context too', () => {
    expect(() => rewriteAdminAtoms(`(NOT (${MYROLES} && ARRAY['admin'::text]))`)).toThrow(/non-positive context/)
  })
  it('rewrites an atom next to a column IS NULL test (aug: insert own)', () => {
    const t = `(${ACT} AND (submitted_by = ${UID}) AND (idof_entry_id IS NULL) AND (reviewer_id IS NULL) AND ((${MYROLES} @> ARRAY['admin'::text]) OR (${MYROLES} @> ARRAY['supervisor'::text])))`
    expect(rewriteAdminAtoms(t).atoms).toHaveLength(1)
  })
  it('allows IS NOT NULL elsewhere in the policy', () => {
    expect(() => rewriteAdminAtoms(`((x IS NOT NULL) AND ${A})`)).not.toThrow()
  })
  it('leaves a policy with NOT but no admin atom alone', () => {
    const t = `(${ACT} AND (NOT (EXISTS (SELECT 1 FROM x))) AND ${anyAdmin('supervisor')})`
    expect(rewriteAdminAtoms(t)).toEqual({ text: norm(t), atoms: [] })
  })
  it('a double-quoted "not" identifier is no NOT operator', () => {
    expect(() => rewriteAdminAtoms(`(${A} AND ("not" = 1))`)).not.toThrow()
  })
  it('ignores NOT / CASE spelled inside a quoted literal', () => {
    expect(() => rewriteAdminAtoms(`(${A} AND (note = 'NOT CASE COALESCE(x)'::text))`)).not.toThrow()
  })
})

const P = (o: Partial<Record<string, unknown>> = {}) => ({
  schema: 'public', table: 'employee_contacts', name: 'employee_contacts: admin_update', cmd: 'UPDATE',
  permissive: 'PERMISSIVE', roles: ['authenticated'], using: `(${ACT} AND ${TIER})`, check: null, ...o,
}) as any

describe('validateAfter', () => {
  it('accepts a tier-aware, wrapped policy', () => expect(validateAfter(P())).toEqual([]))
  it('flags a residual literal admin', () =>
    expect(validateAfter(P({ using: `(${MYROLES} @> ARRAY['admin'::text])` })).join()).toMatch(/admin/))
  it('flags a bare helper call', () =>
    expect(validateAfter(P({ using: 'public.is_admin_tier()' })).join()).toMatch(/unwrapped|bare/))
})

describe('validateAfter (array-literal spelling)', () => {
  it("flags a '{admin}'::text[] literal left behind", () =>
    expect(validateAfter(P({ using: `(${MYROLES} @> '{admin}'::text[])` })).join()).toMatch(/still gates on literal 'admin'/))
})

describe('policyDdl', () => {
  it('quotes names with spaces and colons and keeps the role keyword public unquoted', () => {
    const sql = policyDdl(P({ roles: ['public'], cmd: 'ALL', check: `(${TIER})` }))
    expect(sql).toContain('DROP POLICY IF EXISTS "employee_contacts: admin_update" ON public."employee_contacts";')
    expect(sql).toContain('FOR ALL')
    expect(sql).toContain('TO public')
    expect(sql).toContain(`WITH CHECK ((${TIER}))`)
  })
  it('doubles an embedded double quote', () =>
    expect(policyDdl(P({ name: 'x "y"' }))).toContain('"x ""y"""'))
})

describe('unitSql', () => {
  const u = {
    label: 'U1', header: '-- test header', ddl: [P()], rewritten: [P()],
    expected: [{ table: 'employee_contacts', name: 'employee_contacts: admin_update', cmd: 'UPDATE' },
               { table: 'employee_contacts', name: 'employee_contacts: authenticated read', cmd: 'SELECT' }],
  }
  it('is one T1 unit that passes the template checker', () => {
    const sql = unitSql(u)
    expect(templateProblems(sql, 'u1.sql')).toEqual([])
    expect(sql.match(/^DO \$unit\$/gm)).toHaveLength(1)
  })
  it('checks missing AND unexpected policies, literal admin and the tier', () => {
    const sql = unitSql(u)
    expect(sql).toMatch(/FULL JOIN/)
    expect(sql).toContain("'missing'")
    expect(sql).toContain("'unexpected'")
    expect(sql).toContain("still literal admin")
    expect(sql).toContain("not on the tier")
    expect(sql).toContain("RAISE EXCEPTION 'rls batch unit U1: %'")
  })
  it('checks the active-user gate on A-unit policies', () => {
    expect(unitSql({ ...u, label: 'A1', activeGated: [P()] } as never)).toContain('no active-user gate')
  })
  it('a B unit that shares policies with an A unit refuses to re-run once the A gate is on them (precondition right after the caps)', () => {
    const sql = unitSql({ ...u, label: 'B1 U5', sharedWithActive: [{ label: 'A1', pairs: [{ table: 'employees_name_audit', name: 'employees_name_audit: admin select' }, { table: 'website_leads_trash', name: "web_trash'read" }] }] } as never)
    expect(templateProblems(sql, 'u5.sql')).toEqual([])
    const guard = sql.indexOf('IF EXISTS (SELECT 1 FROM pg_policies')
    expect(guard).toBeGreaterThan(sql.indexOf("transaction_timeout"))
    expect(guard).toBeLessThan(sql.indexOf('DROP POLICY'))
    expect(sql).toContain("('employees_name_audit', 'employees_name_audit: admin select'),")
    expect(sql).toContain("('website_leads_trash', 'web_trash''read')")
    expect(sql).toContain(`~ 'is_active_user\\(\\)') THEN`)
    expect(sql).toContain("RAISE EXCEPTION 'rls batch unit B1 U5: A-unit already applied on (public.employees_name_audit.employees_name_audit: admin select, public.website_leads_trash.web_trash''read); re-running this unit would drop its active-user gate';")
    expect(sql.match(/^DO \$unit\$/gm)).toHaveLength(1)
  })
  it('has no precondition when the unit shares nothing with an A unit', () => {
    for (const sql of [unitSql(u), unitSql({ ...u, sharedWithActive: [] } as never), unitSql({ ...u, label: 'A1', activeGated: [P()] } as never)]) {
      expect(sql).not.toContain('A-unit already applied')
      expect(sql).not.toContain('IF EXISTS (SELECT 1 FROM pg_policies')
    }
  })
  it('the active-gate postcondition fails only a policy that has a predicate and lacks the gate (M15: INSERT-only)', () => {
    const sql = unitSql({ ...u, label: 'A1', activeGated: [P()] } as never)
    // NULL qual (an INSERT policy) is no failure by itself; a policy with neither predicate is a failure.
    expect(sql).toContain(`AND NOT ((qual IS NULL OR qual ~ 'is_active_user\\(\\)') AND (with_check IS NULL OR with_check ~ 'is_active_user\\(\\)')`)
    expect(sql).toContain('AND (qual IS NOT NULL OR with_check IS NOT NULL))')
    expect(sql).not.toContain(`coalesce(qual, '') ~ 'is_active_user`)
  })
})

describe('unitSql emit 2', () => {
  const pp = P({ roles: ['public', 'authenticated'] })
  const u2 = {
    label: 'U1', header: '-- test header', ddl: [pp], rewritten: [pp], emit: 2,
    clauseTier: [{ table: pp.table, name: pp.name, clauses: ['check'] }],
    expected: [{ table: pp.table, name: pp.name, cmd: pp.cmd }],
  }
  it('asserts roles and permissive per DDL\'d policy (typed scalars, sorted roles) and stays a T1 unit', () => {
    const sql = unitSql(u2 as never)
    expect(sql).toContain("('employee_contacts'::text, 'employee_contacts: admin_update'::text, 'PERMISSIVE'::text, ARRAY['authenticated', 'public']::text[])")
    expect(sql).toContain('h.permissive::text IS DISTINCT FROM w.perm')
    expect(sql).toContain('ORDER BY x::text COLLATE "C"')
    expect(sql).not.toMatch(/\(h\.permissive, h\.roles\)|ROW\(/)
    expect(templateProblems(sql, 'u.sql')).toEqual([])
  })
  it('checks the tier per rewritten clause only (WITH CHECK here), never a contains-anywhere test', () => {
    const sql = unitSql(u2 as never)
    expect(sql).toContain("('employee_contacts'::text, 'employee_contacts: admin_update'::text, false, true)")
    expect(sql).not.toContain("r.body !~ 'is_admin_tier")
  })
  it('the residual regex covers an array literal', () => {
    expect(unitSql(u2 as never)).toContain(String.raw`r.body ~ '''admin''::text|''\{[^'']*\madmin\M'`)
  })
  it('emit 1 (the default) output is exactly what it was: no emit-2 SQL', () => {
    const base = { label: 'U1', header: '-- test header', ddl: [pp], rewritten: [pp], expected: u2.expected }
    const sql = unitSql(base as never)
    expect(sql).toBe(unitSql({ ...base, emit: 1, roleAsserts: [], clauseTier: [{ table: 'x', name: 'y', clauses: ['using'] }] } as never))
    expect(sql).toContain("IF r.body !~ 'is_admin_tier\\(\\)' THEN problems := problems || format('not on the tier: public.%s.%s'")
    expect(sql).not.toContain('roles/permissive differ')
  })
})

describe('norm (quote-aware)', () => {
  it('collapses whitespace outside quotes and trims', () => {
    expect(norm('  (a\n  AND   b)  ')).toBe('(a AND b)')
    expect(norm(null)).toBeNull()
  })
  it('leaves quoted content untouched', () => {
    expect(norm("a  =  'x  y'  AND  \"c  d\" = 1")).toBe("a = 'x  y' AND \"c  d\" = 1")
    expect(norm("a = 'it''s  ok'   AND b")).toBe("a = 'it''s  ok' AND b")
  })
})

describe('collapseWsLikeSql (mirrors regexp_replace(x, \'\\s+\', \' \', \'g\'))', () => {
  it('collapses EVERYTHING, quoted or not, and does not trim', () => {
    expect(collapseWsLikeSql("a  =  'x  y' ")).toBe("a = 'x y' ")
  })
})

describe('restoreSection', () => {
  it('restores the exact before text and pins it (whitespace-normalised)', () => {
    const before = P({ using: `(${ACT} AND (${MYROLES} @> ARRAY['admin'::text]))` })
    const sql = restoreSection({ label: 'U1', before: [before], expected: [{ table: before.table, name: before.name, cmd: before.cmd }] })
    expect(sql).toMatch(/^-- BEGIN RESTORE U1$/m)
    expect(sql).toMatch(/^-- END RESTORE U1$/m)
    expect(templateProblems(sql, 'restore.sql')).toEqual([])
    expect(sql).toContain("regexp_replace(coalesce(qual, ''), '\\s+', ' ', 'g')")
  })

  it('pins the collapse-everything form even when a literal holds a double space (the SQL side collapses it too)', () => {
    const before = P({ using: `(${ACT} AND (note = 'two  spaces'::text))` })
    const sql = restoreSection({ label: 'U1', before: [before], expected: [{ table: before.table, name: before.name, cmd: before.cmd }] })
    expect(sql).toContain("''two spaces''::text") // inside the pin literal (quotes doubled)
    expect(sql).toContain("'two  spaces'::text") // the restored DDL itself keeps the real literal
    expect(sql).toMatch(/IS DISTINCT FROM '[^\n]*note = ''two spaces''::text/)
  })
})

describe('restoreSection emit 2 roles check', () => {
  it('compares the PRE-batch roles (a policy restored TO public must end TO public); emit 1 has no such check', () => {
    const before = P({ roles: ['public'], using: `(${ACT})` })
    const args = { label: 'U1', before: [before], expected: [{ table: before.table, name: before.name, cmd: before.cmd }] }
    const sql = restoreSection({ ...args, emit: 2 })
    expect(sql).toContain(`ARRAY['public']::text[])`)
    expect(sql).toContain("format('roles/permissive differ: public.%s.%s', r.tbl, r.pol)")
    expect(sql).toContain("RAISE EXCEPTION 'rls batch restore U1: %'")
    expect(sql).toMatch(/\n\n  FOR r IN WITH want/)
    expect(templateProblems(sql, 'restore.sql')).toEqual([])
    expect(restoreSection(args)).not.toContain('roles/permissive differ')
  })
})

describe('catalogSql', () => {
  it('reads policies, columns (plus profiles), functions, realtime and the tier-without-admin count', () => {
    const sql = catalogSql(['employees', 'leave_applications'], ['is_active_user'])
    for (const k of ["'policies'", "'columns'", "'functions'", "'realtime'", "'tier_without_admin'", "'profiles'", "'leave_applications'"])
      expect(sql).toContain(k)
  })
  it('lists a context table\'s columns but not its policies', () => {
    const sql = catalogSql(['employees', 'leave_applications'], ['is_active_user'], ['sa_client_heads'])
    // columns: the context table is in the relname list next to the batch tables and profiles
    expect(sql).toContain("AND c.relname IN ('employees', 'leave_applications', 'sa_client_heads', 'profiles')")
    // policies (and realtime): only the batch tables
    expect(sql).toContain("FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('employees', 'leave_applications'))")
    expect(sql).toContain("AND tablename IN ('employees', 'leave_applications')),\n  'tier_without_admin'")
    expect(sql.match(/sa_client_heads/g)).toHaveLength(1)
  })
  it('without context is byte-identical to the old SQL (sha256 pin of the pre-context text)', () => {
    const sql = catalogSql(['employees', 'leave_applications'], ['is_active_user'])
    expect(createHash('sha256').update(sql).digest('hex')).toBe('7fd5e89151f75a883c0f6305a04411f6548c076af0d320870f0f37bde3848448')
    expect(catalogSql(['employees', 'leave_applications'], ['is_active_user'], [])).toBe(sql)
  })
})
