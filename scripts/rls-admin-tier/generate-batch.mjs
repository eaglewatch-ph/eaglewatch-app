#!/usr/bin/env node
// scripts/rls-admin-tier/generate-batch.mjs — writes one admin-tier batch from a prod catalog dump.
//
//   node scripts/rls-admin-tier/generate-batch.mjs b1 --print-sql
//        the READ-ONLY catalog query; run it on prod with `supabase db query --read-only --remote=<ref>
//        --output-format json --file <sql file>` (never execute_sql) and save rows[0].dump as
//        docs/rls/batches/b1.prod.json (pretty-printed). Never edit that file by hand.
//   node scripts/rls-admin-tier/generate-batch.mjs b1 --prod-json=docs/rls/batches/b1.prod.json [--compare-snapshot] [--write]
//        plans the batch (refusing anything it cannot prove), compares prod with the committed replay snapshot
//        on the batch tables, and with --write writes the unit migrations and the restore runbook.
//   node scripts/rls-admin-tier/generate-batch.mjs b1 --prod-json=… --check-prod=<fresh dump>
//        in the apply window: prod's batch tables AND the batch's helper functions must still equal the committed dump
//        (else nothing is applied).
//   node scripts/rls-admin-tier/generate-batch.mjs b2 --prod-json=… --unit-state=<fresh dump>
//        reads each policy's exact stage (before / b / a / unknown) against docs/rls/batches/<id>.stage-b.json and
//        <id>.stage-a.json, prints one state per unit and the recovery list; exit 1 on an unknown definition.
//   node scripts/rls-admin-tier/generate-batch.mjs b2 --prod-json=… --explain
//        Markdown table of every rewritten policy (unit, clauses, rules, retained OR arms, A-gate, role move).
// Exit: 0 ok, 1 problems, 2 usage.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { adminLiteralIsLegacy } from '../lib/admin-tier-matchers.mjs'
import {
  norm, rewriteAdminAtoms, hasResidualAdmin, validateAfter, unitSql, restoreSection, catalogSql, ACTIVE,
} from './batch-lib.mjs'

const BASELINE = 'docs/rls/admin-tier-baseline.json'
const SNAPSHOT = 'docs/rls/policies.snapshot.json'
const key = (t, n) => `${t}|${n}`
const allTables = (batch) => [...new Set(batch.units.flatMap((u) => u.tables))]

export function planBatch(batch, dump, baseline) {
  const problems = []
  const byKey = new Map(dump.policies.map((p) => [key(p.table, p.name), p]))
  const bTables = new Set(batch.units.filter((u) => !u.active).flatMap((u) => u.tables))
  const legacy = baseline.policies.filter((e) => e.schema === 'public' && e.kind === 'literal')
  for (const e of legacy) {
    if (batch.match.test(e.table) && !bTables.has(e.table)) problems.push(`uncovered baseline entry public.${e.table}.${e.name} (${e.cmd}): add its table to a unit`)
  }
  const inBatch = legacy.filter((e) => bTables.has(e.table))
  if (inBatch.length !== batch.expectCount) problems.push(`expected ${batch.expectCount} baseline policies on the batch tables, found ${inBatch.length}`)
  if (dump.tier_without_admin !== 0) problems.push(`tier_without_admin = ${dump.tier_without_admin} on prod (must be 0; the CHECK should make this impossible)`)

  const after = new Map() // key -> Policy (B rewrite)
  for (const e of inBatch) {
    const p = byKey.get(key(e.table, e.name))
    if (!p) { problems.push(`public.${e.table}.${e.name}: in the baseline but not in the prod dump`); continue }
    const o = batch.overrides[key(e.table, e.name)]
    let using, check
    const atoms = [] // { clause, rule, roles }: what the rules hit (a hand override is recorded as rule 'override')
    try {
      const rewrite = (clause, text) => { const r = rewriteAdminAtoms(text); atoms.push(...r.atoms.map((a) => ({ clause, ...a }))); return r.text }
      const overridden = (clause, text) => { atoms.push({ clause, rule: 'override', roles: [] }); return text }
      using = o?.using != null ? overridden('using', o.using) : rewrite('using', p.using)
      check = o && 'check' in o ? overridden('check', o.check) : rewrite('check', p.check)
    } catch (err) { problems.push(`public.${e.table}.${e.name}: ${err.message}`); continue }
    if (!o && (hasResidualAdmin(using) || hasResidualAdmin(check))) {
      problems.push(`public.${e.table}.${e.name}: an 'admin' check the rules do not recognise; add an override to the batch definition`)
      continue
    }
    // atomClauses: the clauses that now carry the tier; emit 2 asserts the tier in exactly those. A hand override counts
    // when its own text names the tier helper.
    const text = { using, check }
    const atomClauses = ['using', 'check'].filter((c) => atoms.some((a) => a.clause === c && (a.rule !== 'override' || /is_admin_tier\(\)/.test(text[c]))))
    const q = { ...p, using, check, roles: batch.moves[key(e.table, e.name)]?.roles ?? p.roles, atomClauses, atoms, rolesBefore: p.roles }
    problems.push(...validateAfter(q))
    after.set(key(e.table, e.name), q)
  }

  // A move or override that matches no rewritten policy is a typo or a stale key: refuse, never ignore.
  for (const k of Object.keys(batch.moves ?? {})) if (!after.has(k)) problems.push(`unused move ${k}: matches no policy in the batch`)
  for (const k of Object.keys(batch.overrides ?? {})) if (!after.has(k)) problems.push(`unused override ${k}: matches no policy in the batch`)
  // A policy on a B table that still gates on a legacy admin literal but is not in the baseline would survive the rewrite.
  const inSet = new Set(inBatch.map((e) => key(e.table, e.name)))
  for (const p of dump.policies) {
    if (!bTables.has(p.table) || inSet.has(key(p.table, p.name))) continue
    if (adminLiteralIsLegacy(p.using ?? '') || adminLiteralIsLegacy(p.check ?? '')) problems.push(`legacy admin policy not in the baseline: public.${p.table}.${p.name}`)
  }

  const units = batch.units.map((u) => {
    const tables = new Set(u.tables)
    const onTables = dump.policies.filter((p) => tables.has(p.table))
    for (const t of u.tables) if (!dump.columns?.[t]) problems.push(`${u.label}: table public.${t} is not in the dump`)
    const expected = onTables.map((p) => ({ table: p.table, name: p.name, cmd: p.cmd }))
    let ddl = []
    let activeGated = []
    if (u.active) {
      if (u.active.length !== batch.expectActive) problems.push(`${u.label}: expected ${batch.expectActive} active-user policies, listed ${u.active.length}`)
      for (const a of u.active) {
        const base = after.get(key(a.table, a.name)) ?? byKey.get(key(a.table, a.name))
        if (!base) { problems.push(`${u.label}: public.${a.table}.${a.name} not in the dump`); continue }
        if (/is_active_user\(\)/.test(base.using ?? '')) { problems.push(`${u.label}: public.${a.table}.${a.name} already has an active-user gate`); continue }
        // The gated text is already on the tier where a B unit rewrote it, so this pass records no atoms of its own for those
        // clauses: the policy INHERITS the B unit's atomClauses (else the A unit would ship without a tier postcondition).
        // A policy no B unit rewrote takes the clauses its is_admin() swap hit.
        const swapped = { atoms: [] }
        const gate = (clause, t) => {
          if (t == null) return null
          const r = rewriteAdminAtoms(t, { isAdmin: true })
          if (r.atoms.length) swapped.atoms.push(...r.atoms.map((x) => ({ clause, ...x })))
          return `${ACTIVE} AND (${r.text})`
        }
        const using = gate('using', base.using)
        const check = gate('check', base.check)
        const atomClauses = ['using', 'check'].filter((c) => (base.atomClauses ?? []).includes(c) || swapped.atoms.some((x) => x.clause === c))
        const q = { ...base, using, check, atomClauses, atoms: [...(base.atoms ?? []), ...swapped.atoms] }
        problems.push(...validateAfter(q))
        ddl.push(q)
      }
      activeGated = ddl
    } else {
      ddl = onTables.filter((p) => after.has(key(p.table, p.name))).map((p) => after.get(key(p.table, p.name)))
    }
    const before = onTables.filter((p) => ddl.some((d) => d.table === p.table && d.name === p.name))
    // Policies this B unit rewrites that an A unit of the batch re-gates: re-running the B unit after the A unit would undo it.
    const sharedWithActive = u.active ? [] : batch.units.filter((a) => a.active).map((a) => ({
      label: a.label, pairs: ddl.filter((d) => a.active.some((x) => x.table === d.table && x.name === d.name)).map((d) => ({ table: d.table, name: d.name })),
    })).filter((g) => g.pairs.length > 0)
    return {
      label: u.label, window: !!u.window, file: `supabase/migrations/${u.stamp}_${u.slug}.sql`, tables: u.tables,
      ddl, rewritten: ddl, activeGated, sharedWithActive, expected, before,
    }
  })
  const touched = units.filter((u) => !batch.units.find((b) => b.label === u.label).active).reduce((n, u) => n + u.ddl.length, 0)
  if (touched !== inBatch.length) problems.push(`B units rewrite ${touched} policies, the baseline has ${inBatch.length}`)
  const realtime = (dump.realtime ?? []).filter((t) => allTables(batch).includes(t))
  return { units, problems, realtime }
}

const fp = (p) => JSON.stringify([p.cmd, p.permissive, [...p.roles].sort(), norm(p.using), norm(p.check)])

export function diffPolicySets(a, b, tables) {
  const t = new Set(tables)
  const A = new Map(a.filter((p) => t.has(p.table)).map((p) => [key(p.table, p.name), p]))
  const B = new Map(b.filter((p) => t.has(p.table)).map((p) => [key(p.table, p.name), p]))
  const out = []
  for (const [k, p] of A) {
    if (!B.has(k)) out.push(`only in first: public.${p.table}.${p.name}`)
    else if (fp(p) !== fp(B.get(k))) out.push(`changed public.${p.table}.${p.name}`)
  }
  for (const [k, p] of B) if (!A.has(k)) out.push(`only in second: public.${p.table}.${p.name}`)
  return out.sort()
}

// --check-prod also compares the helper functions the proof ran (pg_get_functiondef is deterministic, so exact text).
// A function present on one side only counts as changed; overloads compare as a sorted set of definitions.
export function diffFunctionSets(a, b, names) {
  const defs = (fns) => {
    const m = new Map()
    for (const f of fns ?? []) m.set(f.name, [...(m.get(f.name) ?? []), f.def].sort())
    return m
  }
  const A = defs(a)
  const B = defs(b)
  return names.filter((n) => JSON.stringify(A.get(n) ?? null) !== JSON.stringify(B.get(n) ?? null) || !A.has(n))
    .map((n) => (A.has(n) || B.has(n) ? `function public.${n}` : `function public.${n}: absent from the committed dump (and the fresh one)`))
}

// --unit-state. A policy's STAGE is which committed stage dump its fresh definition equals (by the diffPolicySets
// fingerprint): before (pre-batch), b (every B unit applied, A not), a (every unit applied). A policy no A unit touches has
// b == a and reads 'a'; one only an A unit touches has before == b and reads 'before'. Matching none = 'unknown'.
export function policyStages(plan, stages, fresh) {
  const index = (d) => new Map(d.policies.map((p) => [key(p.table, p.name), fp(p)]))
  const F = index(fresh)
  const S = { before: index(stages.before), b: index(stages.b), a: index(stages.a) }
  const out = new Map()
  for (const u of plan.units) for (const d of u.ddl) {
    const k = key(d.table, d.name)
    if (out.has(k)) continue
    const cur = F.get(k)
    out.set(k, cur === undefined ? 'unknown' : cur === S.a.get(k) ? 'a' : cur === S.before.get(k) ? 'before' : cur === S.b.get(k) ? 'b' : 'unknown')
  }
  return out
}

// Unit state comes from the stages of the policies the unit DDLs (its ddl list, never `expected`, which also holds the
// untouched policies on its tables). A B unit is applied when all are b/a, not applied when all are before, else partial; an
// A unit is applied when all are a, not applied when all are b/before, else partial; any unknown policy = 'unknown'.
// `recover` = every B unit with a policy not at 'before' plus every A unit with a policy at 'a' or 'unknown' (an A unit whose shared
// policies sit at 'b' has nothing of its own to undo; the B restore returns them; an unknown definition stops forward applies but must still be restored), in restore order (A units, then the B
// units they share policies with, then the rest, newest first); recomputed from each fresh dump, so a lost response never drops a unit from it.
export function unitState(plan, stages, fresh) {
  const st = policyStages(plan, stages, fresh)
  const problems = []
  const name = (d) => `public.${d.table}.${d.name}`
  const units = plan.units.map((u) => {
    const isA = u.activeGated.length > 0
    const at = u.ddl.map((d) => ({ d, s: st.get(key(d.table, d.name)) }))
    const target = isA ? ['a'] : ['b', 'a']
    const notYet = isA ? ['b', 'before'] : ['before']
    const state = at.some((x) => x.s === 'unknown') ? 'unknown'
      : at.every((x) => target.includes(x.s)) ? 'applied'
        : at.every((x) => notYet.includes(x.s)) ? 'not applied' : 'partial'
    return { label: u.label, state, pending: at.filter((x) => !target.includes(x.s)).map((x) => name(x.d)), restorable: isA ? at.some((x) => x.s === 'a' || x.s === 'unknown') : at.some((x) => x.s !== 'before') }
  })
  const seen = new Set()
  for (const u of plan.units) for (const d of u.ddl) {
    if (st.get(key(d.table, d.name)) === 'unknown' && !seen.has(key(d.table, d.name))) { seen.add(key(d.table, d.name)); problems.push(`${u.label}: ${name(d)} matches no committed stage (unknown definition)`) }
  }
  const stateOf = new Map(units.map((u) => [u.label, u.state]))
  for (const a of plan.units.filter((x) => x.activeGated.length)) {
    if (stateOf.get(a.label) !== 'applied') continue
    for (const b of plan.units.filter((x) => x.sharedWithActive.some((g) => g.label === a.label))) {
      if (stateOf.get(b.label) !== 'applied') problems.push(`${a.label} is applied but ${b.label} is ${stateOf.get(b.label)} (the A unit's shared policies need the B unit)`)
    }
  }
  const rank = (u) => (u.activeGated.length ? 0 : u.sharedWithActive.length ? 1 : 2)
  const recover = plan.units.map((u, i) => ({ u, i })).filter(({ u }) => units.find((x) => x.label === u.label).restorable)
    .sort((x, y) => rank(x.u) - rank(y.u) || y.i - x.i).map(({ u }) => u.label)
  return { units: units.map(({ label, state, pending }) => ({ label, state, pending })), recover, problems }
}

// --explain: one row per policy a B unit rewrites (the A-only gates are listed below the table).
const blankQuotedSameLength = (t) => t.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"/g, (m) => 'x'.repeat(m.length))
// Approximate: for every OR group enclosing the tier atom, its arms minus the arm holding the atom, summed (0 = none left).
export function retainedArms(text) {
  if (text == null) return null
  const t = blankQuotedSameLength(text)
  const idx = t.indexOf('is_admin_tier()')
  if (idx < 0) return null
  let pos = idx
  let left = 0
  for (;;) {
    let depth = 0
    let open = -1
    for (let i = pos - 1; i >= 0; i--) {
      if (t[i] === ')') depth++
      else if (t[i] === '(') { if (depth === 0) { open = i; break } depth-- }
    }
    if (open < 0) return left
    let close = open
    depth = 0
    for (let i = open; i < t.length; i++) {
      if (t[i] === '(') depth++
      else if (t[i] === ')' && --depth === 0) { close = i; break }
    }
    let arms = 1
    depth = 0
    for (let i = open + 1; i < close; i++) {
      if (t[i] === '(') depth++
      else if (t[i] === ')') depth--
      else if (depth === 0 && t.startsWith(' OR ', i)) arms++
    }
    left += arms - 1
    pos = open
  }
}

export function explainPlan(plan) {
  const cell = (s) => String(s).replace(/\|/g, '\\|')
  const atomText = (a) => {
    if (a.rule === 'override') return 'override (hand-written)'
    const rest = a.roles.filter((r) => r !== 'admin')
    return `${a.rule} [${a.roles.join(', ')}]${rest.length ? ` → TIER OR ${rest.join(', ')}` : ''}`
  }
  const rows = []
  const perRule = new Map()
  for (const u of plan.units.filter((x) => !x.activeGated.length)) {
    for (const d of u.ddl) {
      const rules = [...new Set((d.atoms ?? []).map(atomText))]
      for (const r of new Set((d.atoms ?? []).map((a) => a.rule))) perRule.set(r, (perRule.get(r) ?? 0) + 1)
      const arms = (d.atomClauses ?? []).map((c) => retainedArms(d[c])).filter((n) => n != null)
      const gated = u.sharedWithActive.some((g) => g.pairs.some((p) => p.table === d.table && p.name === d.name))
      const moved = [...(d.rolesBefore ?? d.roles)].sort().join() !== [...d.roles].sort().join()
      rows.push(`| ${u.label} | ${cell(`${d.table}.${d.name}`)} | ${d.cmd} | ${(d.atomClauses ?? []).map((c) => (c === 'using' ? 'USING' : 'CHECK')).join(' + ') || '-'} | ${cell(rules.join('; ') || '-')} | ${arms.length ? Math.max(...arms) : '-'} | ${gated ? 'yes' : 'no'} | ${moved ? `${d.rolesBefore.join(', ')} → ${d.roles.join(', ')}` : '-'} |`)
    }
  }
  const out = [
    '| Unit | Policy | Cmd | Clauses | Rules hit | Retained OR arms | A-gate | Role move |',
    '|---|---|---|---|---|---|---|---|',
    ...rows,
    '',
    `Rewritten policies: ${rows.length}`,
    'Policies per rule:',
    ...[...perRule].sort(([x], [y]) => x.localeCompare(y)).map(([r, n]) => `- ${r}: ${n}`),
  ]
  const aOnly = plan.units.filter((x) => x.activeGated.length).flatMap((a) => a.ddl.filter((d) => !plan.units.some((b) => !b.activeGated.length && b.ddl.some((x) => x.table === d.table && x.name === d.name))).map((d) => `- ${a.label}: ${d.table}.${d.name}`))
  if (aOnly.length) out.push('', `A-only gates (no B unit rewrites them): ${aOnly.length}`, ...aOnly)
  return out.join('\n') + '\n'
}

export function renderFiles(batch, plan, dump) {
  const files = {}
  const emit2 = batch.emit === 2
  const src = `docs/rls/batches/${batch.id}.prod.json`
  for (const u of plan.units) {
    const header = `-- Admin-tier RLS rewrite, batch ${batch.id.toUpperCase()} (${batch.title}), unit ${u.label}: ${u.tables.join(', ')}.
-- Generated by scripts/rls-admin-tier/generate-batch.mjs ${batch.id} from ${src} (prod, taken ${dump.taken_at}).
-- Do not edit by hand: change scripts/rls-admin-tier/batches/${batch.id}.mjs and regenerate (a Vitest pins this file).
-- ${u.activeGated.length ? 'Adds the is_active_user() gate (owner decision 8)' : 'Moves the admin gate to (SELECT public.is_admin_tier())'} on ${u.ddl.length} policies.
${u.activeGated.length ? '-- Behaviour change: inactive accounts lose these policies (owner decision 8); the is_admin() → tier swap itself changes no one\'s access.' : "-- Today every elevated profile holds 'admin' (profiles_elevated_implies_admin), so the tier rewrite changes no one's access."}
-- LOCKS: DROP/CREATE POLICY takes ACCESS EXCLUSIVE on each table briefly; T1 caps (lock 2 s, transaction 20 s).${batch.sourceGuard ? '\n-- Source guard: the unit locks its tables first, then refuses (before any DROP) a policy that no longer has the committed prod text.' : ''}
-- ${u.window ? 'Apply ONLY in the 02:00–04:00 PHT quiet window.' : 'Apply in the batch window session (recommended) or a low-traffic hour.'}
${u.sharedWithActive.map((g) => `-- Must not be re-run after ${g.label}: it would drop ${g.label}'s active-user gate on ${g.pairs.length} shared policies (a precondition refuses).\n`).join('')}-- Restore: docs/runbooks/${batch.dumpDate}-rls-${batch.id}-restore.sql §(${u.label}). Spec: docs/superpowers/specs/2026-10-08-rls-admin-tier-pr1-design.md §4.`
    files[u.file] = unitSql({ label: `${batch.id.toUpperCase()} ${u.label}`, header, ddl: u.ddl, expected: u.expected, rewritten: u.rewritten, activeGated: u.activeGated, sharedWithActive: u.sharedWithActive,
      ...(batch.sourceGuard ? { sourceBefore: u.before } : {}),
      ...(emit2 ? { emit: 2, roleAsserts: u.ddl, clauseTier: u.ddl.filter((d) => d.atomClauses?.length).map((d) => ({ table: d.table, name: d.name, clauses: d.atomClauses })) } : {}) })
  }
  // An A unit's restore returns the shared policies to the literal-admin text, so the B unit(s) that rewrote them must be restored after it.
  const orderLines = plan.units.filter((a) => a.activeGated.length).map((a) => {
    const bs = plan.units.filter((b) => b.sharedWithActive.some((g) => g.label === a.label)).map((b) => b.label)
    return bs.length ? `-- A restore of ${a.label} must be followed by a restore of the B unit(s) it shares policies with (${bs.join(', ')}), so those tables are wholly pre-batch; any restored state = do not merge, start again from Task 10 Step 1 in a later window.\n` : ''
  }).join('')
  // emit 2: the header is derived from the plan (this batch's id, its own shared policies, no step numbers of any plan).
  const sharedBlocks = plan.units.filter((a) => a.activeGated.length).map((a) => {
    const bs = plan.units.filter((b) => b.sharedWithActive.some((g) => g.label === a.label))
    const names = bs.flatMap((b) => b.sharedWithActive.filter((g) => g.label === a.label).flatMap((g) => g.pairs.map((p) => `public.${p.table}.${p.name}`)))
    return { a, bs, names }
  }).filter((x) => x.bs.length)
  // emit 2: the sections follow unitState's `recover` order (A units, then the B units sharing policies with an A unit, then the rest, newest first).
  const rank = (u) => (u.activeGated.length ? 0 : u.sharedWithActive.length ? 1 : 2)
  const restoreOrder = plan.units.map((u, i) => ({ u, i })).sort((x, y) => rank(x.u) - rank(y.u) || y.i - x.i).map(({ u }) => u)
  const labelsAt = (r) => restoreOrder.filter((u) => rank(u) === r).map((u) => u.label)
  const hasA = labelsAt(0).length > 0
  const restoreOrderLine = !hasA && !labelsAt(1).length
    ? `Run the sections in the order they appear (newest unit first: ${labelsAt(2).join(', ')}), which is the order the --unit-state recover list prints.`
    : `Run the sections in the order they appear, which is the order the --unit-state recover list prints: ${[
    labelsAt(0).length ? `the A unit(s) first (${labelsAt(0).join(', ')})` : '',
    labelsAt(1).length ? `then the B units sharing policies with them (${labelsAt(1).join(', ')})` : '',
    labelsAt(2).length ? `then the remaining B units, newest first (${labelsAt(2).join(', ')})` : '',
  ].filter(Boolean).join(', ')}.`
  const preLine = hasA
    ? `-- Each section restores PRE-${batch.id.toUpperCase()} prod text (the pins compare Postgres's deparse), so an A unit's section also returns the
-- policies it shares with a B unit to their literal-admin text: behaviour-neutral while profiles_elevated_implies_admin holds.`
    : `-- Each section restores PRE-${batch.id.toUpperCase()} prod text (the pins compare Postgres's deparse); the batch has no A unit, so every section stands alone
-- and the restored text is behaviour-neutral while profiles_elevated_implies_admin holds.`
  const restoreHeader2 = `-- Restore for admin-tier batch ${batch.id.toUpperCase()}: each section puts its unit's policies back to prod's text
-- from ${src} (taken ${dump.taken_at}) and pins that text. Each section is one T1 unit and runs on its own
-- through apply_migration (its DROP sits inside the DO block). ${restoreOrderLine}
${preLine}
${sharedBlocks.map((x) => `-- ${x.a.label} shares ${x.names.length} policies with ${x.bs.map((b) => b.label).join(', ')}: ${x.names.join(', ')}.
-- A restore of ${x.a.label} must be followed by a restore of the B unit(s) it shares policies with (${x.bs.map((b) => b.label).join(', ')}), so those tables are wholly pre-batch; any restored state = do not merge, start again from the apply step in a later window.
`).join('')}-- On a lock timeout nothing changed: retry after 60 s, at most 3 times, then report.
`
  const restoreHeader = emit2 ? restoreHeader2 : `-- Restore for admin-tier batch ${batch.id.toUpperCase()}: each section puts its unit's policies back to prod's text
-- from ${src} (taken ${dump.taken_at}) and pins that text. Each section is one T1 unit and runs on its own
-- through apply_migration (its DROP sits inside the DO block). Run A1 before the B units it overlaps.
-- Each section restores PRE-B1 prod text (the pins compare Postgres's deparse), so A1's section also returns U5's two shared
-- policies (employees_name_audit: admin select, website_leads_trash_admin_read) to their literal-admin text: behaviour-neutral
-- while profiles_elevated_implies_admin holds. After an A1-only restore U5 need not be re-asserted for access, but the batch must not merge.
${orderLines}-- On a lock timeout nothing changed: retry after 60 s, at most 3 times, then report.
`
  const order = emit2 ? restoreOrder : [...plan.units].reverse() // emit 1: A1 first, then U6 … U1
  files[`docs/runbooks/${batch.dumpDate}-rls-${batch.id}-restore.sql`] = restoreHeader + '\n' + order.map((u) =>
    restoreSection({ label: u.label, before: u.before, expected: u.expected, ...(emit2 ? { emit: 2 } : {}) })).join('\n')
  return files
}

function readDump(path) {
  const d = JSON.parse(readFileSync(path, 'utf8'))
  return typeof d.dump === 'string' ? JSON.parse(d.dump) : d
}

export function main(argv) {
  const id = argv[0]
  if (!id || id.startsWith('--')) { console.error('usage: generate-batch.mjs <batch> --print-sql | --prod-json=<file> [--baseline=<file>] [--compare-snapshot] [--check-prod=<file>] [--unit-state=<file> [--batches-dir=<dir>]] [--explain] [--write]'); return Promise.resolve(2) }
  if (!existsSync(new URL(`./batches/${id}.mjs`, import.meta.url))) { console.error(`unknown batch ${id}: no scripts/rls-admin-tier/batches/${id}.mjs`); return Promise.resolve(2) }
  const opt = (n) => { const a = argv.find((x) => x === `--${n}` || x.startsWith(`--${n}=`)); return a === undefined ? undefined : a.includes('=') ? a.split('=').slice(1).join('=') : true }
  const actions = ['print-sql', 'check-prod', 'unit-state', 'explain', 'write'].filter((n) => opt(n) !== undefined)
  if (actions.length > 1) { console.error(`conflicting flags: ${actions.map((n) => `--${n}`).join(' and ')} cannot be combined (pick one)`); return Promise.resolve(2) }
  return import(/* @vite-ignore */ `./batches/${id}.mjs`).then(({ default: batch }) => {
    if (opt('print-sql')) { console.log(catalogSql(allTables(batch), batch.functions, batch.context?.tables ?? [])); return 0 }
    const prodPath = opt('prod-json')
    if (!prodPath || prodPath === true) { console.error('--prod-json=<file> is required'); return 2 }
    // In the apply window the baseline has already shrunk (Task 7), so the drift check never plans the batch.
    const fresh = opt('check-prod')
    if (fresh === true) { console.error('--check-prod=<fresh dump> is required (a bare --check-prod would skip the check)'); return 2 }
    const unitStateArg = opt('unit-state')
    if (unitStateArg === true) { console.error('--unit-state=<fresh dump> is required (a bare --unit-state would skip the check)'); return 2 }
    const dump = readDump(prodPath)
    if (fresh) {
      const freshDump = readDump(fresh)
      const d = [...diffPolicySets(dump.policies, freshDump.policies, allTables(batch)), ...diffFunctionSets(dump.functions, freshDump.functions, batch.functions ?? [])]
      for (const x of d) console.error(`✗ prod changed since the committed dump: ${x}`)
      if (d.length) return 1
      console.log(`check-prod: prod still equals ${prodPath} on ${allTables(batch).length} tables and ${(batch.functions ?? []).filter((n) => (dump.functions ?? []).some((x) => x.name === n)).length} functions`)
      return 0
    }
    if (unitStateArg) {
      // The live baseline has shrunk by apply time, so the plan comes from the dump-time baseline committed with the batch.
      const dir = opt('batches-dir') && opt('batches-dir') !== true ? opt('batches-dir') : 'docs/rls/batches'
      // A batch with no A unit has no separate "after A" stage: it is the B stage (no duplicate <id>.stage-a.json).
      const hasA = batch.units.some((u) => u.active)
      const files = { baseline: `${dir}/${id}.baseline-before.json`, b: `${dir}/${id}.stage-b.json`, ...(hasA ? { a: `${dir}/${id}.stage-a.json` } : {}) }
      for (const p of Object.values(files)) if (!existsSync(p)) { console.error(`--unit-state needs ${p} (missing)`); return 2 }
      const plan = planBatch(batch, dump, JSON.parse(readFileSync(files.baseline, 'utf8')))
      if (plan.problems.length) { for (const p of plan.problems) console.error(`✗ ${p}`); return 1 }
      const stageB = readDump(files.b)
      const r = unitState(plan, { before: dump, b: stageB, a: hasA ? readDump(files.a) : stageB }, readDump(unitStateArg))
      for (const u of r.units) console.log(`${u.label}: ${u.state}${u.pending.length ? ` (pending: ${u.pending.join(', ')})` : ''}`)
      console.log(`recover: ${r.recover.join(', ') || '(none)'}`)
      for (const p of r.problems) console.error(`✗ ${p}`)
      return r.problems.length ? 1 : 0
    }
    const bl = opt('baseline')
    const baseline = JSON.parse(readFileSync(bl && bl !== true ? bl : BASELINE, 'utf8'))
    const plan = planBatch(batch, dump, baseline)
    let bad = plan.problems.length > 0
    for (const p of plan.problems) console.error(`✗ ${p}`)
    if (opt('compare-snapshot')) {
      const snap = JSON.parse(readFileSync(SNAPSHOT, 'utf8')).policies
      const d = diffPolicySets(dump.policies, snap, allTables(batch))
      for (const x of d) console.error(`✗ prod vs replay snapshot: ${x} (explain it in the batch definition or fix the drift first)`)
      if (d.length) bad = true
      else console.log(`prod vs replay snapshot: identical on ${allTables(batch).length} tables`)
    }
    if (opt('explain')) { if (!bad) process.stdout.write(explainPlan(plan)); return bad ? 1 : 0 }
    for (const u of plan.units) console.log(`${u.label}${u.window ? ' (quiet window)' : ''}: ${u.ddl.length} policies on ${u.tables.length} tables → ${u.file}`)
    if (plan.realtime.length) console.log(`realtime-published batch tables (smoke them): ${plan.realtime.join(', ')}`)
    if (bad) return 1
    if (opt('write')) for (const [f, text] of Object.entries(renderFiles(batch, plan, dump))) { writeFileSync(f, text); console.log(`wrote ${f}`) }
    return 0
  })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main(process.argv.slice(2)).then((c) => process.exit(c))
