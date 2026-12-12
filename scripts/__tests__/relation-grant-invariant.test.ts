// Unit test for the relation-grant catalog invariant's SQL GENERATOR
// (`scripts/lib/relation-grant-invariant.mjs`, run by `npm run verify:relation-grants`).
//
// **What this file can and cannot prove.** The invariant itself is a catalog
// query, and no amount of string assertion tells you whether it MEASURES
// anything — that question is answered by the runner's own self-test, which
// manufactures each violation shape inside a rolled-back transaction against a
// real Postgres and requires the query to report it (43 cases, run in CI as a
// step of `migration-replay.yml`). Four deliberate sabotages of the generator
// were driven through it before this landed and each one reddened exactly the
// case that names it: counting RESTRICTIVE policies as admitting →
// `restrictive-policy-only`; matching a policy without regard to the role it
// names → `policy-for-anon-only`; dropping the `pg_attribute.attacl` arm →
// `column-grant-only`; narrowing `relkind` to tables → all four sequence cases
// plus the census `sequences=0` tripwire.
//
// So what is left for a unit test is the part the self-test cannot reach: the
// generator's INPUT handling. Every identifier in the query is interpolated
// from JS, and an exception entry is the one thing in this guard a future
// author edits by hand. The assertions below are dominated by what must be
// REFUSED — an entry that silently produced no SQL, or produced SQL that
// parsed as something else, would suppress a finding while the self-test
// stayed green (it never sees the real EXCEPTIONS list).

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  BORN_CLOSED_TRIGGER,
  buildInvariantSql,
  EXCEPTIONS,
  SESSION_ROLES,
  TABLE_ALLOWED_PRIVILEGES,
  VIEW_ALLOWED_PRIVILEGES,
  ZERO_GRANT_ROLES,
} from '../lib/relation-grant-invariant.mjs'

const p = (rel: string) => fileURLToPath(new URL(rel, import.meta.url))

describe('buildInvariantSql — input handling', () => {
  it('refuses an object name that is not a bare identifier', () => {
    for (const bad of [`x'; drop table y; --`, 'Public.Foo', 'foo bar', '', 'foo"bar']) {
      expect(() =>
        buildInvariantSql({ exceptions: [{ object: bad, role: 'authenticated', privileges: ['USAGE'] }] }),
      ).toThrow(/unsafe exception object/)
    }
  })

  it('refuses a role name that is not a bare identifier', () => {
    expect(() => buildInvariantSql({ roles: ['anon', "auth'ed"] })).toThrow(/unsafe role/)
    expect(() =>
      buildInvariantSql({ exceptions: [{ object: 'foo_seq', role: 'a b', privileges: ['USAGE'] }] }),
    ).toThrow(/unsafe exception role/)
  })

  it('refuses a privilege that is not an upper-case ACL verb', () => {
    // Lower case matters: aclexplode returns 'USAGE', so a lower-case entry
    // would never match and would read as "the exception lost its privilege"
    // — a false red — or, on the extra side, as a permanent finding.
    for (const bad of ['usage', 'USAGE, SELECT', 'US AGE']) {
      expect(() =>
        buildInvariantSql({ exceptions: [{ object: 'foo_seq', role: 'anon', privileges: [bad] }] }),
      ).toThrow(/unsafe privilege/)
    }
  })

  it('refuses an exception with an empty privilege list', () => {
    // An empty list means "hold nothing", which is what the invariant already
    // demands — so it is not an exception, it is a silent suppression.
    expect(() =>
      buildInvariantSql({ exceptions: [{ object: 'foo_seq', role: 'anon', privileges: [] }] }),
    ).toThrow(/lists no privileges/)
  })

  it('refuses an empty role set rather than emitting a query that measures nothing', () => {
    expect(() => buildInvariantSql({ roles: [] })).toThrow(/no session roles/)
  })
})

describe('buildInvariantSql — output shape', () => {
  const sql = buildInvariantSql()

  it('names every session role in the query it generates', () => {
    for (const r of SESSION_ROLES) expect(sql).toContain(`('${r}')`)
  })

  it('carries every declared exception into the query', () => {
    for (const e of EXCEPTIONS) {
      expect(sql).toContain(`'${e.object}'::text`)
      for (const p of e.privileges) expect(sql).toContain(`'${p}'`)
    }
  })

  it('emits every finding kind the runner reports on', () => {
    // The runner prints whatever comes back, so a kind dropped from the query
    // disappears without any test noticing. Pin the vocabulary here.
    for (const kind of [
      'missing-session-role',
      'deny-all-table-granted',
      'rls-off-table-granted',
      'sequence-granted',
      'anon-granted-relation',
      'view-nonselect-granted',
      'table-verb-not-allowed',
      'exception-object-missing',
      'exception-privilege-lost',
      'exception-privilege-extra',
      'function-public-execute',
      'function-anon-execute',
      'born-closed-trigger-missing',
      'born-closed-trigger-misconfigured',
      'census',
    ]) {
      expect(sql).toContain(`'${kind}'`)
    }
  })

  it('still emits a valid, exception-free query when the allowlist is empty', () => {
    // `EXCEPTIONS` is one entry away from empty (see the biometrics follow-up),
    // and an empty VALUES list is a syntax error — the `where false` guard is
    // what keeps that from being discovered on the day the entry is removed.
    const none = buildInvariantSql({ exceptions: [] })
    expect(none).toContain('where false')
    expect(none).not.toContain("'biometric_scans_id_seq'")
  })
})

describe('the anon zero ratchet', () => {
  // 🔒 The second invariant: `anon` must hold NOTHING on ANY relation in public.
  // Its real anti-blindness control is the runner's self-test, where nine
  // manufactured shapes (a PUBLIC-policy table, a TO-anon-policy table, a view, a
  // matview, a column grant, a grant to PUBLIC, and the exception hatch both
  // ways) are each reported — all nine returned NOTHING against the pre-ratchet
  // generator, measured. What a unit test can add is the part no live run
  // notices: the ways this arm can be silently WEAKENED back to what it replaced.
  const sql = buildInvariantSql()

  it('is anon-only, and a strict subset of the roles being judged', () => {
    // 🚨 Not a style point. `authenticated` legitimately holds grants on ~220
    // relations, so generalising this list to SESSION_ROLES reds the whole repo:
    // measured at 220 live findings, with 8 of the 26 self-test cases failing
    // (including `authenticated-granted-view`, which exists for this).
    expect(ZERO_GRANT_ROLES).toEqual(['anon'])
    for (const r of ZERO_GRANT_ROLES) expect(SESSION_ROLES).toContain(r)
  })

  it('refuses a zero-grant role it is not judging, rather than measuring nothing', () => {
    // A typo ('annon') resolves to no role_oid, the arm returns no rows, and the
    // guard reports a clean run over an empty population — this repo's signature
    // failure mode. The generator throws instead.
    expect(() => buildInvariantSql({ zeroGrantRoles: ['annon'] })).toThrow(/zero-grant role/)
    expect(() => buildInvariantSql({ roles: ['authenticated'] })).toThrow(/zero-grant role/)
  })

  it('emits an UNCONDITIONAL arm — no policy reasoning, no RLS flag', () => {
    // The whole point: eight tables escaped the conditional arm because a
    // PERMISSIVE policy naming anon or PUBLIC satisfies it by construction
    // (20260910200000). Re-introducing a policy join here would re-open exactly
    // that class, and the self-test's `anon-granted-despite-public-policy` case
    // would be the only thing between it and a green run. Pin it from both sides.
    const arm = /select 'anon-granted-relation',[\s\S]*?\n\n/.exec(sql)?.[0]
    expect(arm, 'the anon ratchet arm is gone from the query').toBeTruthy()
    expect(arm).not.toContain('policy_roles')
    expect(arm).not.toContain('relrowsecurity')
    expect(arm).not.toContain('relkind in')
    // ...and prove those three assertions can still SEE such a reference, or they
    // pass for the wrong reason: the conditional arm right above uses all three.
    const conditional = /select 'deny-all-table-granted',[\s\S]*?\n\n/.exec(sql)?.[0]
    expect(conditional).toContain('policy_roles')
    expect(conditional).toContain('relrowsecurity')
    expect(conditional).toContain('relkind in')
    // The escape hatch is the ONE condition it may carry.
    expect(arm).toContain('from exceptions e')
  })

  it('scans every relkind — the `rel` CTE carries no relkind filter', () => {
    // Until the ratchet landed this CTE read `and c.relkind in ('r','p','S')` and
    // every arm inherited the narrowing. Restoring it is invisible to a live run
    // except through the census (`views=0`), because a query that stops looking at
    // views reports no findings on views: 6 of the 26 self-test cases catch it,
    // and so does this.
    const rel = /\nrel as \(\n[\s\S]*?\n\),/.exec(sql)?.[0]
    expect(rel, 'the rel CTE is gone from the query').toBeTruthy()
    expect(rel).toContain("n.nspname = 'public'")
    // relkind is legitimately SELECTED (every arm reads it); what must not come
    // back is a relkind PREDICATE, so look only past the `where`.
    const RELKIND_PREDICATE = /where[\s\S]*relkind/
    expect(rel, 'a relkind filter is back on the shared scan set').not.toMatch(RELKIND_PREDICATE)
    // Control: the matcher must be able to SEE one, or the line above passes for
    // the wrong reason. This is the exact text the CTE carried before the ratchet.
    expect("rel as (\n  select c.oid, c.relkind\n  where n.nspname = 'public'\n    and c.relkind in ('r', 'p', 'S')\n),").toMatch(
      RELKIND_PREDICATE,
    )
  })

  it('keeps the census reporting every population the runner reds on', () => {
    // The runner's tripwire is a regex over the census TEXT, so renaming a census
    // key silently disables it — a fail-open with no red anywhere. Read the key
    // list out of the runner and require the query to still emit each one.
    const runner = readFileSync(p('../check-relation-grants.mjs'), 'utf8')
    const alternation = /\(\^\|\\s\)\(([a-z|-]+)\)=0/.exec(runner)?.[1]
    expect(alternation, "the runner's census zero-tripwire is gone").toBeTruthy()
    const keys = alternation!.split('|')
    // The two the ratchet added must be among them, or a narrowed scan set is
    // unobservable.
    expect(keys).toContain('views')
    expect(keys).toContain('all-granted-pairs')
    for (const k of keys) expect(sql, `census no longer reports ${k}`).toContain(`${k}=%s`)
    // The structural tripwire's own two subjects.
    expect(runner).toContain("num('session-granted-pairs')")
    expect(runner).toContain("num('all-granted-pairs')")
    expect(sql).toContain('session-granted-pairs=%s')
  })

  it('disables the arm only when asked explicitly, and says so in SQL', () => {
    // `zeroGrantRoles: []` exists for one caller (the `missing-session-role`
    // self-test case, whose role set contains no anon). The control is that the
    // DEFAULT does not produce the disabled shape — otherwise this assertion
    // would pass over a ratchet that was off for everybody.
    const off = buildInvariantSql({ zeroGrantRoles: [] })
    expect(/zero_roles as \(\n[\s\S]*?\n\),/.exec(off)?.[0]).toContain('where false')
    expect(/zero_roles as \(\n[\s\S]*?\n\),/.exec(sql)?.[0]).toContain("role_name in ('anon')")
  })
})

describe('the view read-only ratchet', () => {
  const sql = buildInvariantSql()

  it('permits SELECT and nothing else', () => {
    // The whole reason this arm is safe to state flatly for `authenticated`
    // where the zero ratchet is not: it judges the VERB, never the COUNT, so
    // the ~220 legitimate SELECT grants of the signed-in app cannot red.
    expect(VIEW_ALLOWED_PRIVILEGES).toEqual(['SELECT'])
  })

  it('is an ALLOWLIST in the emitted SQL, not a list of forbidden verbs', () => {
    // A denylist would have to be kept in step with Postgres — MAINTAIN did not
    // exist before 17 and all 27 relations this arm was written against carry
    // it. The emitted test must be "not in the permitted set", so the four write
    // verbs must NOT appear as literals of this arm. Scoped to the ARM, not the
    // whole query: the table verb ratchet's allowlist legitimately names three of
    // them, and a whole-query scan would have to be loosened to survive that.
    const arm = sql.slice(sql.indexOf("'view-nonselect-granted'"))
    const upToNextArm = arm.slice(0, arm.indexOf('union all'))
    expect(upToNextArm).toContain("not (p = any (array['SELECT']::text[]))")
    for (const verb of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'MAINTAIN']) {
      expect(upToNextArm, `${verb} is named as a forbidden verb — that is a denylist`).not.toContain(`'${verb}'`)
    }
  })

  it('refuses an empty allowlist rather than asserting a view may hold nothing', () => {
    // `[]` reads as "disable the arm" and would in fact assert the STRICTER
    // anon-zero rule for every session role, redding the 5 views that hold a
    // legitimate SELECT. Neither reading is what a caller passing `[]` wants.
    for (const bad of [[], null, 'SELECT']) {
      expect(() => buildInvariantSql({ viewAllowedPrivileges: bad as string[] })).toThrow(
        /viewAllowedPrivileges is empty/,
      )
    }
    // ...but an OMITTED option is not an empty one: it must fall through to the
    // default, or every existing caller would start throwing.
    expect(() => buildInvariantSql({ viewAllowedPrivileges: undefined })).not.toThrow()
  })

  it('interpolates a caller-supplied allowlist, so the self-test override is real', () => {
    const widened = buildInvariantSql({ viewAllowedPrivileges: ['SELECT', 'REFERENCES'] })
    expect(widened).toContain("array['REFERENCES','SELECT']::text[]")
  })

  it('refuses an allowlist verb that is not an upper-case ACL verb', () => {
    expect(() => buildInvariantSql({ viewAllowedPrivileges: ['select'] })).toThrow(/unsafe privilege/)
  })

  it('judges views and matviews only — never a table', () => {
    // Containment is the risk in the other direction: an arm that leaked onto
    // relkind (r) would red the ~220 tables that legitimately grant
    // authenticated INSERT behind a permissive policy. The self-test case
    // `view-arm-ignores-tables` is the executable half of this.
    expect(sql).toContain("where g.relkind in ('v', 'm')")
  })

  it('honours EXCEPTIONS, so a load-bearing view grant is declarable', () => {
    // Every other arm defers to the same asserted-both-ways allowlist; an arm
    // that did not would make a genuine exception unfixable.
    const arm = sql.slice(sql.indexOf("'view-nonselect-granted'"))
    const upToNextArm = arm.slice(0, arm.indexOf('union all'))
    expect(upToNextArm).toContain('e.object_name = g.relname')
  })

  it('reports updatability rather than filtering on it', () => {
    // A residue grant that is inert today goes live the day the view gains an
    // INSTEAD OF trigger, with no ACL change to notice — so all 27 holders are
    // findings and the mask only steers triage. If this ever moves into the
    // WHERE clause, 26 of the 27 stop being reported.
    const arm = sql.slice(sql.indexOf("'view-nonselect-granted'"))
    const upToNextArm = arm.slice(0, arm.indexOf('union all'))
    expect(upToNextArm).toContain('pg_relation_is_updatable')
    expect(upToNextArm.slice(upToNextArm.indexOf('where '))).not.toContain('pg_relation_is_updatable')
  })

  it('gives the arm its own census population', () => {
    // `views` counts RELATIONS and stays at 40 even if this arm's relkind filter
    // drifts to nothing; only this number goes to zero with it.
    expect(sql).toContain('view-granted-pairs=%s')
    const runner = readFileSync(p('../check-relation-grants.mjs'), 'utf8')
    const alternation = /\(\^\|\\s\)\(([a-z|-]+)\)=0/.exec(runner)?.[1]
    expect(alternation!.split('|')).toContain('view-granted-pairs')
  })
})

describe('the table verb ratchet', () => {
  // 🔒 On a table a session role may hold the four verbs PostgREST can issue and
  // RLS can gate, and nothing else. 189 prod tables carried authenticated
  // TRUNCATE/REFERENCES/TRIGGER/MAINTAIN on 2026-09-23 and no arm reported them,
  // because the conditional arms ask WHETHER a policy admits the role, never
  // WHICH verbs it holds. The executable proof is the runner's self-test (five
  // cases, three sabotages driven through them); what is pinned here is the ways
  // the arm can be quietly weakened back.
  const sql = buildInvariantSql()
  const armOf = (q: string) => {
    const arm = q.slice(q.indexOf("'table-verb-not-allowed'"))
    return arm.slice(0, arm.indexOf('union all'))
  }

  it('permits exactly the four DML verbs', () => {
    expect(TABLE_ALLOWED_PRIVILEGES).toEqual(['DELETE', 'INSERT', 'SELECT', 'UPDATE'])
  })

  it('is an ALLOWLIST in the emitted SQL, not the residue verbs found today', () => {
    // A denylist spelled as TRUNCATE/TRIGGER/MAINTAIN passes the TRUNCATE case
    // and misses REFERENCES — measured: 2 self-test cases red under exactly that
    // sabotage. MAINTAIN is PG17; the next verb will not be in anybody's list.
    const arm = armOf(sql)
    expect(arm, 'the table verb arm is gone from the query').toContain('table-verb-not-allowed')
    expect(arm).toContain("not (p = any (array['DELETE','INSERT','SELECT','UPDATE']::text[]))")
    for (const verb of ['TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) {
      expect(arm, `${verb} is named as a forbidden verb — that is a denylist`).not.toContain(`'${verb}'`)
    }
  })

  it('does NOT consult policies — a permissive policy says nothing about TRUNCATE', () => {
    // The whole class hid behind a policy that correctly admits authenticated.
    // Measured: adding a policy_roles filter here reds 3 self-test cases,
    // starting with `authenticated-truncate-on-policied-table`.
    const arm = armOf(sql)
    expect(arm).not.toContain('policy_roles')
    expect(arm).not.toContain('relrowsecurity')
  })

  it('judges tables and foreign tables — never a view or a sequence', () => {
    // Views have their own stricter allowlist; sequences have the sequence arm
    // plus the verb-exact EXCEPTIONS entry. `table-verb-arm-ignores-views` is the
    // executable half; a filter drifted to views reds 6 self-test cases.
    expect(armOf(sql)).toContain("where g.relkind in ('r', 'p', 'f')")
  })

  it('honours EXCEPTIONS, like every other arm', () => {
    expect(armOf(sql)).toContain('e.object_name = g.relname')
  })

  it('refuses an empty allowlist rather than asserting no one may touch any table', () => {
    for (const bad of [[], null, 'SELECT']) {
      expect(() => buildInvariantSql({ tableAllowedPrivileges: bad as string[] })).toThrow(
        /tableAllowedPrivileges is empty/,
      )
    }
    expect(() => buildInvariantSql({ tableAllowedPrivileges: undefined })).not.toThrow()
    expect(() => buildInvariantSql({ tableAllowedPrivileges: ['select'] })).toThrow(/unsafe privilege/)
  })

  it('interpolates a caller-supplied allowlist, so an override is real', () => {
    expect(armOf(buildInvariantSql({ tableAllowedPrivileges: ['SELECT'] }))).toContain("array['SELECT']::text[]")
  })

  it('gives the arm its own census population, and the runner floors it', () => {
    expect(sql).toContain('table-granted-pairs=%s')
    const runner = readFileSync(p('../check-relation-grants.mjs'), 'utf8')
    const alternation = /\(\^\|\\s\)\(([a-z|-]+)\)=0/.exec(runner)?.[1]
    expect(alternation!.split('|')).toContain('table-granted-pairs')
  })

  it('ships with the migration that makes it hold', () => {
    // The arm was written against 189 live findings; landing it without the
    // cleanup would red every migration PR's replay on the day it merged.
    const m = p('../../supabase/migrations/20260923120000_revoke_session_role_table_residue_verbs.sql')
    expect(existsSync(m)).toBe(true)
    const body = readFileSync(m, 'utf8')
    // Same allowlist, spelled the same way, or the two drift apart.
    expect(body).toContain(`array[${TABLE_ALLOWED_PRIVILEGES.map((v) => `'${v}'`).join(', ')}]`)
    // And it proves the DML half survived, not only that the residue is gone.
    expect(body).toContain('it overshot the allowlist')
  })
})

describe('EXCEPTIONS', () => {
  it('gives every entry a reason naming the call site that needs it', () => {
    for (const e of EXCEPTIONS) {
      expect(e.reason, `${e.object} has no reason`).toBeTruthy()
      expect(e.reason.length, `${e.object}'s reason is too short to be a reason`).toBeGreaterThan(60)
    }
  })

  it('keeps the biometrics import grant narrow — USAGE and SELECT, never UPDATE', () => {
    // UPDATE on a sequence is setval. 20260909000000 deliberately dropped it
    // while re-granting the rest; widening this array would put it back with
    // no migration and no review.
    const seq = EXCEPTIONS.find((e) => e.object === 'biometric_scans_id_seq')
    expect(seq).toBeDefined()
    expect(seq!.role).toBe('authenticated')
    expect([...seq!.privileges].sort()).toEqual(['SELECT', 'USAGE'])
  })
})

describe('the guard has NO allowlist — the ratchet that replaced the baseline', () => {
  // 🏁 Until 2026-09-10 this file also tested scripts/lib/relation-grant-baseline.mjs,
  // 176 legacy `deny-all-table-granted / anon` findings the guard excused. The
  // last of them were revoked by
  // supabase/migrations/20260910100000_revoke_anon_grants_on_deny_all_tables.sql;
  // production and a from-zero replay then both reported ZERO and the file was
  // deleted.
  //
  // What that file's tests were really protecting was a RATCHET — "an
  // rls-off-table-granted finding must be FIXED, never baselined". With no
  // allowlist at all the ratchet is total and holds for every kind, so these two
  // assertions replace all six of them. They are deliberately about the runner's
  // SOURCE rather than its behaviour: the behaviour needs a live Postgres (the
  // 17-case self-test in migration-replay.yml), and the failure mode worth
  // pinning here is a future author quietly re-introducing a list to file a
  // finding in instead of fixing it.
  const runner = readFileSync(p('../check-relation-grants.mjs'), 'utf8')

  it('does not import a baseline/allowlist module, and no such file exists', () => {
    expect(
      existsSync(p('../lib/relation-grant-baseline.mjs')),
      'the baseline file is back — re-introducing it re-opens the class 20260910100000 closed; ' +
        'a finding belongs in a REVOKE migration, or in EXCEPTIONS with the call site that needs it',
    ).toBe(false)
    // Match the IMPORT, not the NAME: the runner's own comment explains what the
    // baseline was and why it is gone, and a bare /relation-grant-baseline/ would
    // red on that comment — the same "does it LOOK like X" trap that has bitten
    // three guards in this repo (see the eaglewatch-static-guards skill).
    expect(runner, 'check-relation-grants.mjs imports a baseline again').not.toMatch(
      /^\s*import[^\n]*relation-grant-baseline/m,
    )
    // ...and prove that assertion can still SEE an import, or it proves nothing.
    expect(runner).toMatch(/^\s*import[^\n]*relation-grant-invariant\.mjs'/m)
  })

  it('fails on ANY finding rather than on findings beyond a known set', () => {
    // The old runner computed `fresh = live.filter(r => !known.has(key(r)))` and
    // failed on `fresh`. If that shape comes back, the count of excused findings
    // becomes a thing to keep in step again — and a regenerated list is not
    // distinguishable from a fixed one.
    expect(runner, 'the runner no longer fails on the whole finding set').toContain('if (live.length) {')
    expect(runner, 'a filtered finding set is back — see the comment above').not.toMatch(
      /const\s+fresh\s*=\s*live\.filter/,
    )
  })
})

describe('the born-closed arms (routines + the event trigger)', () => {
  const sql = buildInvariantSql()
  const migration = readFileSync(
    p('../../supabase/migrations/20260923140000_functions_born_closed.sql'),
    'utf8',
  )
  const tagsIn = (text: string) => [...text.matchAll(/'((?:CREATE|ALTER) [A-Z]+)'/g)].map((m) => m[1]).sort()

  it('pins the tag list to the migration in BOTH places it is spelled', () => {
    // The trigger's WHEN TAG list and the postcondition's want_tags are two
    // copies in one file; the invariant is a third. Drift between any two is a
    // trigger that exists and is enabled but no longer covers a path.
    const whenTag = /when tag in \(([^)]*)\)/i.exec(migration)?.[1]
    const wantTags = /want_tags text\[\] := array\[([^\]]*)\]/.exec(migration)?.[1]
    expect(whenTag, 'WHEN TAG list not found in the migration').toBeTruthy()
    expect(wantTags, 'want_tags not found in the migration').toBeTruthy()
    const pinned = [...BORN_CLOSED_TRIGGER.tags].sort()
    expect(tagsIn(whenTag!)).toEqual(pinned)
    expect(tagsIn(wantTags!)).toEqual(pinned)
    expect(migration).toContain(`create event trigger ${BORN_CLOSED_TRIGGER.name}`)
    expect(migration).toContain(`create or replace function ${BORN_CLOSED_TRIGGER.fn.replace('()', '')}()`)
  })

  it('reads the DEFAULT ACL when proacl is NULL — a never-granted function holds PUBLIC', () => {
    // proacl NULL means acldefault(), which is {owner=X, =X}. A read of proacl
    // alone calls the most-open function in the schema clean.
    expect(sql).toContain("coalesce(p.proacl, acldefault('f', p.proowner))")
  })

  it('excludes extension members from both routine arms and counts them separately', () => {
    expect(sql.match(/not r\.is_extension_member/g)?.length).toBe(2)
    expect(sql).toContain('extension-routines=%s')
  })

  it('judges the trigger on event, enabled state, function and tags', () => {
    expect(sql).toContain(`e.evtname = '${BORN_CLOSED_TRIGGER.name}'`)
    expect(sql).toContain("b.evtenabled in ('O', 'A')")
    expect(sql).toContain("b.evtevent = 'ddl_command_end'")
    expect(sql).toContain(`b.evtfoid = to_regprocedure('${BORN_CLOSED_TRIGGER.fn}')`)
    for (const tag of BORN_CLOSED_TRIGGER.tags) expect(sql).toContain(`'${tag}'`)
    // …and on the function BODY, because a hollowed-out one passes every check above.
    expect(sql).toContain("position('revoke execute on routine %s from public' in fp.prosrc) > 0")
    expect(sql).not.toMatch(/prosrc i?like/)
    expect(migration).toContain("'revoke execute on routine %s from public'")
  })
})
