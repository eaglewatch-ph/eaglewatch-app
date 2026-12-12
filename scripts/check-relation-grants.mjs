#!/usr/bin/env node
// Runs the relation-grant catalog invariant (scripts/lib/relation-grant-invariant.mjs)
// against a live database, and — first — proves that it can still see.
//
//   node scripts/check-relation-grants.mjs --docker            # auto-find supabase_db_*
//   node scripts/check-relation-grants.mjs --docker=<container>
//   node scripts/check-relation-grants.mjs --database-url=postgresql://...
//   node scripts/check-relation-grants.mjs --print-sql          # paste at prod
//   node scripts/check-relation-grants.mjs --docker --no-self-test
//   node scripts/check-relation-grants.mjs --database-url=$SUPABASE_DB_URL \
//     --no-self-test --skip-without-url                        # the weekly prod arm
//
// PRODUCTION. Until 2026-09-22 this ran against a from-zero local replay and
// NOWHERE ELSE, so a grant that exists only on production — added by hand in the
// SQL editor, or left behind when a migration silently failed to apply — was
// invisible to every job in this repo. That is not hypothetical: it is exactly
// how `v_overdue_movements` and `v_employee_effective_status` carried
// authenticated INSERT/UPDATE/DELETE on prod from May until September (#1176).
// definer-drift.yml reads production weekly but compares FUNCTION grants only.
// The production arm is that workflow's second job; it passes --no-self-test
// because the self-test manufactures violations with DDL (it renames a sequence)
// and that must never run against a live database. What replaces it there is the
// census floor below, which is unconditional: it proves the read SAW production
// rather than proving the query can still catch a planted violation. The
// catching half is proved on every migration PR by the local arm, off the same
// query builder.
//
// 🚨 THE SELF-TEST IS THE POINT, AND IT RUNS BY DEFAULT.
// Every static guard in this repo shares one failure mode: a matcher that
// matches nothing reports a CLEAN run. A catalog query has exactly the same
// mode — a `relkind` filter that drifts, a policy join that silently widens,
// a `roles` CTE that resolves to nothing, and this prints "invariant holds"
// over a population of zero. So before the real check, each violation shape is
// MANUFACTURED inside a transaction that is rolled back, and the query must
// report it. A case whose expectation is `[]` is just as load-bearing: without
// `denyall-suppressed-by-policy` and `permissive-policy-to-public`, a query
// that flagged every granted table would pass every red case and prove nothing.
//
// Exit 0 only if the self-test matched on every case AND the live catalog has
// zero findings. The census row is printed either way, because "0 findings" is
// only meaningful next to the size of what was examined.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import process from 'node:process'
import { BORN_CLOSED_TRIGGER, buildInvariantSql, EXCEPTIONS, SESSION_ROLES, TABLE_ALLOWED_PRIVILEGES, VIEW_ALLOWED_PRIVILEGES, ZERO_GRANT_ROLES } from './lib/relation-grant-invariant.mjs'

const argv = process.argv.slice(2)
const arg = (name) => {
  const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`))
  if (!hit) return undefined
  const eq = hit.indexOf('=')
  return eq === -1 ? true : hit.slice(eq + 1)
}

if (arg('print-sql')) {
  console.log(buildInvariantSql())
  process.exit(0)
}

// Dump the findings, one per line. Until 2026-09-10 this regenerated the array
// body of scripts/lib/relation-grant-baseline.mjs; that file is gone (see below)
// and the flag is now a reporting aid. The old spelling still works, because it
// is what every note and skill about this guard says.
const printFindings = Boolean(arg('print-findings') || arg('print-baseline'))

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------
const dockerArg = arg('docker')
const urlArg = arg('database-url') ?? process.env.DATABASE_URL

let psqlArgv
if (dockerArg) {
  let container = typeof dockerArg === 'string' ? dockerArg : ''
  if (!container) {
    // Prefer THIS repo's project by name. A developer machine routinely has
    // another Supabase project's stack up (supabase_db_<other>), and silently
    // asserting this repo's invariant against someone else's catalog is the
    // most confusing possible failure — it would report findings that are not
    // ours, or a clean run over a database that never replayed our migrations.
    const projectId = (/^\s*project_id\s*=\s*"([^"]+)"/m.exec(
      fs.readFileSync(new URL('../supabase/config.toml', import.meta.url), 'utf8'),
    ) ?? [])[1]
    if (projectId) {
      const exact = `supabase_db_${projectId}`
      const up = execFileSync('docker', ['ps', '--filter', `name=^${exact}$`, '--format', '{{.Names}}'], {
        encoding: 'utf8',
      }).trim()
      if (up !== exact) {
        console.error(
          `check-relation-grants: this repo's local stack (${exact}) is not running.\n` +
            "Start it with `supabase start` + `supabase db reset`, or name a database explicitly with " +
            '--docker=<container> / --database-url=... . Refusing to fall back to whatever ' +
            'other supabase_db_* stack happens to be up: asserting this repo invariant against ' +
            'another project catalog reports findings that are not ours, or a clean run over a ' +
            'database that never replayed our migrations.',
        )
        process.exit(2)
      }
      container = exact
    }
  }
  if (!container) {
    const names = execFileSync('docker', ['ps', '--filter', 'name=supabase_db_', '--format', '{{.Names}}'], {
      encoding: 'utf8',
    })
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
    if (names.length !== 1) {
      console.error(
        names.length === 0
          ? 'check-relation-grants: no running supabase_db_* container — start one, or pass --docker=<name> / --database-url=...'
          : `check-relation-grants: ${names.length} supabase_db_* containers running (${names.join(', ')}) — name one with --docker=<container> rather than guessing`,
      )
      process.exit(2)
    }
    container = names[0]
  }
  psqlArgv = ['docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', 'postgres', '-qAt', '-v', 'ON_ERROR_STOP=1', '-f', '-']]
} else if (urlArg && urlArg !== true) {
  psqlArgv = ['psql', [urlArg, '-qAt', '-v', 'ON_ERROR_STOP=1', '-f', '-']]
} else if (arg('skip-without-url')) {
  // For the SCHEDULED production arm only (.github/workflows/definer-drift.yml).
  // Same bargain audit-definer-drift.mjs already strikes with its two secrets: a
  // weekly job that is red purely because a credential has not been added yet
  // opens a tripwire issue every Monday, and a tripwire nobody believes is worse
  // than no tripwire. Adding the secret is what switches the arm on.
  //
  // Never pass this on a PR path — there a missing connection means the guard
  // did not run, and exit 2 is the correct, loud answer.
  console.log(
    'check-relation-grants: SKIPPED — no --database-url and no DATABASE_URL in the environment.\n' +
      '  This arm reads live production and cannot run without it. Add SUPABASE_DB_URL as a\n' +
      '  repository secret (see .github/workflows/definer-drift.yml) to switch it on.\n' +
      '  NOTE: this run verified nothing about production.',
  )
  process.exit(0)
} else {
  console.error('check-relation-grants: pass --docker[=container], --database-url=..., or set DATABASE_URL (or --print-sql)')
  process.exit(2)
}

/** Run SQL, return stdout. Throws with the server error text on failure. */
function run(sql) {
  try {
    return execFileSync(psqlArgv[0], psqlArgv[1], { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
  } catch (e) {
    const out = `${e.stdout ?? ''}${e.stderr ?? ''}`.trim()
    throw new Error(out || String(e))
  }
}

/** Run the invariant (optionally after `setup`, always rolled back) → rows. */
function query({ setup = '', sql = buildInvariantSql() } = {}) {
  const wrapped = `BEGIN;
${setup}
SELECT coalesce(json_agg(t)::text, '[]') FROM (
${sql}
) t;
ROLLBACK;`
  // json_agg pretty-prints across lines, so the payload is the whole stdout, not
  // its last line. With psql -q the BEGIN/ROLLBACK tags are suppressed, leaving
  // nothing else on it.
  const out = run(wrapped)
  const a = out.indexOf('[')
  const b = out.lastIndexOf(']')
  if (a === -1 || b < a) throw new Error(`check-relation-grants: psql returned no JSON for the invariant query\n${out}`)
  return JSON.parse(out.slice(a, b + 1))
}

const key = (r) => `${r.kind}\t${r.object}\t${r.role}`
const findings = (rows) => rows.filter((r) => r.kind !== 'census')
const censusOf = (rows) => rows.find((r) => r.kind === 'census')

// ---------------------------------------------------------------------------
// The self-test — one manufactured world per violation shape.
//
// `expect` is the set of (kind, object, role) the query must report ON TOP OF
// whatever the live catalog already reports. A case with `expect: []` asserts
// the query stays SILENT, which is what stops "flag everything" from passing.
// ---------------------------------------------------------------------------
const T = 'public.zz_grantguard_t'
const V = 'public.zz_grantguard_v'
const M = 'public.zz_grantguard_m'
const F = 'public.zz_grantguard_f()'
const mkFn = `CREATE FUNCTION ${F} RETURNS int LANGUAGE sql AS 'SELECT 1';`
const BC = BORN_CLOSED_TRIGGER.name
const mkTable = (cols = 'id int') => `CREATE TABLE ${T} (${cols});`
const rls = `ALTER TABLE ${T} ENABLE ROW LEVEL SECURITY;`
// A view and a matview over that table. Both are relkinds the three CONDITIONAL
// arms deliberately ignore (no RLS to reason about — `npm run lint:invoker` owns
// the equivalent question for them), so before the anon zero ratchet an anon
// grant here was invisible to this guard and to every other one in the repo.
const mkView = `${mkTable()} CREATE VIEW ${V} AS SELECT id FROM ${T};`
const mkMatview = `${mkTable()} CREATE MATERIALIZED VIEW ${M} AS SELECT id FROM ${T};`

// The anon zero ratchet's escape hatch, exercised on a VIEW. The real EXCEPTIONS
// are carried through so the biometrics sequence stays excused and the case can
// be judged against the ordinary baseline; only the extra entry is new.
const withViewException = (privileges) =>
  buildInvariantSql({
    exceptions: [
      ...EXCEPTIONS,
      {
        object: 'zz_grantguard_v',
        role: 'anon',
        privileges,
        reason: 'self-test only — proves an anon grant CAN be declared and is then asserted in both directions like every other entry',
      },
    ],
  })

export const SELF_TEST_CASES = [
  {
    name: 'denyall-table-granted',
    why: 'the ordinary spelling of the finding — RLS on, no policy, granted',
    setup: `${mkTable()} ${rls} GRANT SELECT ON TABLE ${T} TO authenticated;`,
    expect: [['deny-all-table-granted', 'zz_grantguard_t', 'authenticated']],
  },
  {
    name: 'denyall-suppressed-by-policy',
    why: 'CONTROL — a permissive policy naming the role must silence it, or the case above proves only that the query flags everything',
    setup: `${mkTable()} ${rls} CREATE POLICY zz_p ON ${T} FOR SELECT TO authenticated USING (true); GRANT SELECT ON TABLE ${T} TO authenticated;`,
    expect: [],
  },
  {
    name: 'policy-for-anon-only',
    why: '🔑 ROLES, NOT COUNT — the table HAS a policy, so a count-based reading calls it clean, but nothing admits `authenticated`',
    setup: `${mkTable()} ${rls} CREATE POLICY zz_p ON ${T} FOR SELECT TO anon USING (true); GRANT SELECT ON TABLE ${T} TO authenticated;`,
    expect: [['deny-all-table-granted', 'zz_grantguard_t', 'authenticated']],
  },
  {
    name: 'restrictive-policy-only',
    why: '🔑 a RESTRICTIVE policy only ever subtracts — with no permissive policy the table still admits nothing, and it too has a non-zero policy count',
    setup: `${mkTable()} ${rls} CREATE POLICY zz_p ON ${T} AS RESTRICTIVE FOR SELECT TO authenticated USING (true); GRANT SELECT ON TABLE ${T} TO authenticated;`,
    expect: [['deny-all-table-granted', 'zz_grantguard_t', 'authenticated']],
  },
  {
    name: 'permissive-policy-to-public',
    why: 'CONTROL — a policy with no TO clause is PUBLIC (polroles = {0}); the pg_has_role branch must not choke on oid 0 and must count it as admitting',
    setup: `${mkTable()} ${rls} CREATE POLICY zz_p ON ${T} FOR SELECT USING (true); GRANT SELECT ON TABLE ${T} TO authenticated;`,
    expect: [],
  },
  {
    name: 'column-grant-only',
    why: 'a table-level-only test reads this as ungranted — the employees column grants are exactly this shape',
    setup: `${mkTable('id int, secret text')} ${rls} GRANT SELECT (secret) ON TABLE ${T} TO authenticated;`,
    expect: [['deny-all-table-granted', 'zz_grantguard_t', 'authenticated']],
  },
  {
    name: 'public-grant-reaches-both-roles',
    why: 'a grant to PUBLIC names neither role but reaches both — and the anon half is reported TWICE, by the conditional arm and by the zero ratchet, which is the deliberate overlap',
    setup: `${mkTable()} ${rls} GRANT SELECT ON TABLE ${T} TO PUBLIC;`,
    expect: [
      ['deny-all-table-granted', 'zz_grantguard_t', 'anon'],
      ['deny-all-table-granted', 'zz_grantguard_t', 'authenticated'],
      ['anon-granted-relation', 'zz_grantguard_t', 'anon'],
    ],
  },
  {
    name: 'truncate-only-grant',
    why: 'TRUNCATE is the one verb RLS does not gate, so a SELECT-only test would call this clean — and since the table verb ratchet it is reported TWICE, by the conditional arm and by the verb arm, which is the deliberate overlap',
    setup: `${mkTable()} ${rls} GRANT TRUNCATE ON TABLE ${T} TO authenticated;`,
    expect: [
      ['deny-all-table-granted', 'zz_grantguard_t', 'authenticated'],
      ['table-verb-not-allowed', 'zz_grantguard_t', 'authenticated'],
    ],
  },
  {
    name: 'rls-off-granted',
    why: 'the neighbouring, strictly worse shape — granted with no RLS at all',
    setup: `${mkTable()} GRANT SELECT ON TABLE ${T} TO authenticated;`,
    expect: [['rls-off-table-granted', 'zz_grantguard_t', 'authenticated']],
  },
  {
    name: 'ungranted-denyall-table',
    why: 'CONTROL — it is the GRANT that trips the invariant, not merely the absence of a policy',
    setup: `${mkTable()} ${rls}`,
    expect: [],
  },
  {
    name: 'sequence-granted',
    why: 'RLS cannot gate a sequence, so any session-role grant is a finding',
    setup: `CREATE SEQUENCE public.zz_grantguard_s; GRANT USAGE ON SEQUENCE public.zz_grantguard_s TO anon;`,
    expect: [
      ['sequence-granted', 'zz_grantguard_s', 'anon'],
      ['anon-granted-relation', 'zz_grantguard_s', 'anon'],
    ],
  },
  {
    name: 'ungranted-sequence',
    why: 'CONTROL — a sequence is not a finding merely for existing',
    setup: `CREATE SEQUENCE public.zz_grantguard_s;`,
    expect: [],
  },
  {
    name: 'exception-privilege-lost',
    why: '🚨 the deliberate exception is asserted in the POSITIVE direction — revoking it breaks the CrossChex import with 42501, which no test would otherwise catch',
    setup: `REVOKE USAGE ON SEQUENCE public.biometric_scans_id_seq FROM authenticated;`,
    expect: [['exception-privilege-lost', 'biometric_scans_id_seq', 'authenticated']],
    detail: 'missing: USAGE',
  },
  {
    name: 'exception-privilege-extra',
    why: 'the exception must stay narrow — UPDATE on a sequence is setval, which 20260909000000 deliberately dropped',
    setup: `GRANT UPDATE ON SEQUENCE public.biometric_scans_id_seq TO authenticated;`,
    expect: [['exception-privilege-extra', 'biometric_scans_id_seq', 'authenticated']],
    detail: 'unexpected: UPDATE',
  },
  {
    name: 'exception-is-role-scoped',
    why: 'the entry excuses (object, role) — anon on the very same sequence must still be a finding',
    setup: `GRANT USAGE ON SEQUENCE public.biometric_scans_id_seq TO anon;`,
    expect: [
      ['sequence-granted', 'biometric_scans_id_seq', 'anon'],
      ['anon-granted-relation', 'biometric_scans_id_seq', 'anon'],
    ],
  },
  {
    name: 'exception-object-missing',
    why: 'an allowlist entry pointing at nothing is a finding, so the list cannot rot into a silent suppression',
    setup: `ALTER SEQUENCE public.biometric_scans_id_seq RENAME TO zz_grantguard_renamed_s;`,
    expect: [
      ['exception-object-missing', 'biometric_scans_id_seq', 'authenticated'],
      ['sequence-granted', 'zz_grantguard_renamed_s', 'authenticated'],
    ],
  },
  {
    name: 'missing-session-role',
    why: 'CONTROL on the generator itself — a role the query cannot resolve must be reported, not silently measured as an empty population',
    // `zeroGrantRoles: []` because this role set does not contain `anon`, and the
    // generator REFUSES a zero-grant role it is not judging rather than emitting a
    // ratchet arm that resolves to nothing. That refusal is the point (a typo would
    // otherwise disable the ratchet in silence) and it is unit-tested; here it just
    // means this case has to say out loud that it is not exercising the ratchet.
    sql: buildInvariantSql({ roles: ['zz_no_such_role'], exceptions: [], zeroGrantRoles: [] }),
    setup: '',
    // Judged on its own baseline (a different role set), see runCase().
    ownBaseline: true,
    expect: [['missing-session-role', 'zz_no_such_role', 'zz_no_such_role']],
  },

  // -------------------------------------------------------------------------
  // 🔒 THE ANON ZERO RATCHET. Every case below reported NOTHING before it landed.
  // The first two are the class that escaped two migration sweeps: a PERMISSIVE
  // policy naming anon or PUBLIC satisfies the conditional arm by construction,
  // so `deny-all-table-granted` is correctly silent and the grant is invisible.
  // -------------------------------------------------------------------------
  {
    name: 'anon-granted-despite-public-policy',
    why: '🔑 THE CLASS THAT ESCAPED — RLS on, granted to anon, and a permissive policy with no TO clause (= TO PUBLIC). The conditional arm is SILENT here by design, which is exactly how the eight tables of 20260910200000 survived two sweeps; only the unconditional ratchet reports it',
    setup: `${mkTable()} ${rls} CREATE POLICY zz_p ON ${T} FOR SELECT USING (true); GRANT SELECT ON TABLE ${T} TO anon;`,
    expect: [['anon-granted-relation', 'zz_grantguard_t', 'anon']],
  },
  {
    name: 'anon-granted-despite-anon-policy',
    why: 'the other spelling of the same escape — a policy naming anon EXPLICITLY. TO anon and TO PUBLIC are two ways to satisfy the conditional arm and the ratchet must not care about either',
    setup: `${mkTable()} ${rls} CREATE POLICY zz_p ON ${T} FOR SELECT TO anon USING (true); GRANT SELECT ON TABLE ${T} TO anon;`,
    expect: [['anon-granted-relation', 'zz_grantguard_t', 'anon']],
  },
  {
    name: 'anon-granted-view',
    why: 'a VIEW is outside the conditional arms entirely (no RLS to reason about), so this was a shape NO guard in this repo covered — the reason the ratchet has no relkind filter at all',
    setup: `${mkView} GRANT SELECT ON ${V} TO anon;`,
    expect: [['anon-granted-relation', 'zz_grantguard_v', 'anon']],
    detail: 'SELECT on view',
  },
  {
    name: 'anon-granted-matview',
    why: 'and a MATERIALIZED view — a second relkind past the filter, and one RLS cannot gate at all, so a grant here is unconditionally readable data',
    setup: `${mkMatview} GRANT SELECT ON ${M} TO anon;`,
    expect: [['anon-granted-relation', 'zz_grantguard_m', 'anon']],
    detail: 'SELECT on materialized view',
  },
  {
    name: 'anon-column-grant-on-view',
    why: 'the attacl arm has to reach the widened relkind set too — a table-level-only read of a view calls this ungranted',
    setup: `${mkView} GRANT SELECT (id) ON ${V} TO anon;`,
    expect: [['anon-granted-relation', 'zz_grantguard_v', 'anon']],
  },
  {
    name: 'anon-public-grant-on-view',
    why: 'and the grantee-0 arm — a grant to PUBLIC on a view names anon nowhere but reaches it. Note only the ANON row is expected: authenticated also holds it, and that is not a finding, which is the next case',
    setup: `${mkView} GRANT SELECT ON ${V} TO PUBLIC;`,
    expect: [['anon-granted-relation', 'zz_grantguard_v', 'anon']],
  },
  {
    name: 'authenticated-granted-view',
    why: '🚨 CONTROL, and the load-bearing one — the ZERO ratchet is ANON-ONLY. authenticated legitimately holds grants on ~221 relations (that is the signed-in app); a zero ratchet generalised to SESSION_ROLES would red the entire repo, and every case above would still pass. It is now doing DOUBLE duty: it is also the control for the view read-only ratchet below, which must leave a plain SELECT on a view alone — the 5 views on prod that hold SELECT and nothing else are this case',
    setup: `${mkView} GRANT SELECT ON ${V} TO authenticated;`,
    expect: [],
  },
  {
    name: 'authenticated-write-on-view',
    why: '🔒 THE VIEW READ-ONLY RATCHET, and the shape #1176 actually was. No arm before it judged this: the conditional arms filter relkind to (r,p,S) and the zero ratchet is anon-only, so an authenticated INSERT on a view fell between them. The live-prod arm read production on 2026-09-22 and reported ZERO FINDINGS over 27 views in this state',
    setup: `${mkView} GRANT SELECT, INSERT ON ${V} TO authenticated;`,
    expect: [['view-nonselect-granted', 'zz_grantguard_v', 'authenticated']],
    // A simple single-table view is auto-updatable (mask 28), so the write really
    // does reach zz_grantguard_t — which is what makes this the severe spelling
    // and pins the triage half of the detail, not just the verb.
    detail: 'INSERT on view (AUTO-UPDATABLE',
  },
  {
    name: 'authenticated-nonwrite-nonselect-on-view',
    why: '🔑 IT IS AN ALLOWLIST, NOT A WRITE DENYLIST — and this is the case that proves the difference. REFERENCES is not one of INSERT/UPDATE/DELETE/TRUNCATE, so a denylist spelled with those four verbs passes this case while the allowlist reports it. That is the property that makes the arm survive a new Postgres verb (MAINTAIN did not exist before 17, and all 27 prod holders carry it)',
    setup: `${mkView} GRANT SELECT, REFERENCES ON ${V} TO authenticated;`,
    expect: [['view-nonselect-granted', 'zz_grantguard_v', 'authenticated']],
    detail: 'REFERENCES on view',
  },
  {
    name: 'authenticated-write-on-matview',
    why: 'the second relkind. Postgres ACCEPTS `GRANT INSERT` on a materialized view even though the DML could never run, so this is ACL residue that can exist and must still be reported — an arm that read relkind \'v\' alone would call it clean',
    setup: `${mkMatview} GRANT SELECT, INSERT ON ${M} TO authenticated;`,
    expect: [['view-nonselect-granted', 'zz_grantguard_m', 'authenticated']],
    // Mask 0 — a matview is never auto-updatable, which is the other half of the
    // detail and the reason updatability is REPORTED rather than filtered on.
    detail: 'INSERT on materialized view (inert today',
  },
  {
    name: 'view-arm-ignores-tables',
    why: '🚨 CONTROL on containment — the view arm must not leak onto relkind (r). A table legitimately grants authenticated INSERT behind a permissive policy roughly 220 times in this app; an arm whose relkind filter drifted to include tables would red every one of them, and a SELECT-only control could never catch it because SELECT is the allowed verb',
    setup: `${mkTable()} ${rls} CREATE POLICY zz_p ON ${T} FOR ALL USING (true); GRANT SELECT, INSERT ON TABLE ${T} TO authenticated;`,
    expect: [],
  },

  // -------------------------------------------------------------------------
  // 🔒 THE TABLE VERB RATCHET. The first case is the shape 189 prod tables were
  // in on 2026-09-23 and every arm above called clean: a permissive policy admits
  // authenticated (so the conditional arm is satisfied by construction, exactly
  // as it should be) and the grant carries a verb no policy can gate.
  // -------------------------------------------------------------------------
  {
    name: 'authenticated-truncate-on-policied-table',
    why: '🔑 THE SHAPE 189 PROD TABLES WERE IN — a permissive policy admits authenticated, so the conditional arm is correctly SILENT, and the grant still carries TRUNCATE, which no policy gates. Before this arm nothing in the repo reported it',
    setup: `${mkTable()} ${rls} CREATE POLICY zz_p ON ${T} FOR ALL TO authenticated USING (true); GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON TABLE ${T} TO authenticated;`,
    expect: [['table-verb-not-allowed', 'zz_grantguard_t', 'authenticated']],
    detail: 'TRUNCATE on table',
  },
  {
    name: 'authenticated-dml-on-policied-table',
    why: '🚨 CONTROL, and the load-bearing one — the four DML verbs behind a permissive policy are the normal, correct shape of ~190 tables. An arm that flagged them would red the whole signed-in app, and the case above would still pass',
    setup: `${mkTable()} ${rls} CREATE POLICY zz_p ON ${T} FOR ALL TO authenticated USING (true); GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${T} TO authenticated;`,
    expect: [],
  },
  {
    name: 'authenticated-references-on-policied-table',
    why: '🔑 IT IS AN ALLOWLIST, NOT A TRUNCATE DENYLIST — REFERENCES is none of the verbs anyone worries about first, and a list spelled as the four residue verbs found today would have to grow the next time Postgres adds one (MAINTAIN is PG17). The allowlist reports it with no edit',
    setup: `${mkTable()} ${rls} CREATE POLICY zz_p ON ${T} FOR ALL TO authenticated USING (true); GRANT SELECT, REFERENCES ON TABLE ${T} TO authenticated;`,
    expect: [['table-verb-not-allowed', 'zz_grantguard_t', 'authenticated']],
    detail: 'REFERENCES on table',
  },
  {
    name: 'authenticated-column-references',
    why: 'the attacl half — a COLUMN-level REFERENCES is a real grant a table-level-only read calls clean',
    setup: `${mkTable()} ${rls} CREATE POLICY zz_p ON ${T} FOR ALL TO authenticated USING (true); GRANT SELECT ON TABLE ${T} TO authenticated; GRANT REFERENCES (id) ON TABLE ${T} TO authenticated;`,
    expect: [['table-verb-not-allowed', 'zz_grantguard_t', 'authenticated']],
    detail: 'REFERENCES on table',
  },
  {
    name: 'table-verb-arm-ignores-views',
    why: 'CONTAINMENT — a view is the view arm\'s, whose allowlist is stricter. A TRUNCATE on a view must be reported ONCE, by that arm; a table arm whose relkind filter leaked onto views would double-report every one',
    setup: `${mkView} GRANT SELECT, TRUNCATE ON ${V} TO authenticated;`,
    expect: [['view-nonselect-granted', 'zz_grantguard_v', 'authenticated']],
  },
  {
    name: 'anon-exception-excuses-a-view',
    why: 'CONTROL on the escape hatch — a declared (object, role) entry silences the ratchet, so a genuinely load-bearing anon grant is declarable rather than unfixable',
    setup: `${mkView} GRANT SELECT ON ${V} TO anon;`,
    sql: withViewException(['SELECT']),
    expect: [],
  },
  {
    name: 'anon-exception-privilege-extra-on-view',
    why: '🔑 …and it is still asserted BOTH WAYS on a non-table relkind. This is the case that pins ONE shared grant read: if the exception machinery read only tables and sequences, `actual` here would be empty and the query would report `exception-privilege-lost` on SELECT — a permanent false red — instead of the INSERT nobody declared',
    setup: `${mkView} GRANT SELECT, INSERT ON ${V} TO anon;`,
    sql: withViewException(['SELECT']),
    expect: [['exception-privilege-extra', 'zz_grantguard_v', 'anon']],
    detail: 'unexpected: INSERT',
  },
  {
    name: 'function-born-closed',
    why: '🔑 BEHAVIOUR, not shape — a new function with no REVOKE must come out closed. Without the event trigger it is born {=X,…} and this case reports function-public-execute',
    setup: mkFn,
    expect: [],
  },
  {
    name: 'function-granted-to-public',
    why: 'the shape the trigger removes at birth, re-added by hand afterwards',
    setup: `${mkFn} GRANT EXECUTE ON FUNCTION ${F} TO PUBLIC;`,
    expect: [['function-public-execute', 'zz_grantguard_f()', 'PUBLIC']],
  },
  {
    name: 'function-granted-to-anon',
    why: 'the anon zero ratchet, extended to routines',
    setup: `${mkFn} GRANT EXECUTE ON FUNCTION ${F} TO anon;`,
    expect: [['function-anon-execute', 'zz_grantguard_f()', 'anon']],
  },
  {
    name: 'function-granted-to-authenticated',
    why: 'CONTROL — an explicit authenticated grant is the normal shape of ~156 functions; an arm that flagged it would red the signed-in app',
    setup: `${mkFn} GRANT EXECUTE ON FUNCTION ${F} TO authenticated;`,
    expect: [],
  },
  {
    name: 'function-with-default-acl',
    why: '🔑 proacl NULL means the DEFAULT ACL, which includes PUBLIC — a read of proacl alone calls it clean. Manufactured by creating it while the trigger is disabled, which the trigger arm must ALSO report',
    setup: `ALTER EVENT TRIGGER ${BC} DISABLE; ${mkFn}`,
    expect: [
      ['function-public-execute', 'zz_grantguard_f()', 'PUBLIC'],
      ['born-closed-trigger-misconfigured', BC, '-'],
    ],
  },
  {
    name: 'born-closed-trigger-dropped',
    why: 'the trigger gone entirely — the one state in which every later function ships open again',
    setup: `DROP EVENT TRIGGER ${BC};`,
    expect: [['born-closed-trigger-missing', BC, '-']],
  },
  {
    name: 'born-closed-trigger-hollowed',
    why: '🔑 present, enabled, every tag — and a body that closes nothing. The weekly prod arm cannot run DDL, so it must catch this from the function source; this case proves it does, and that the born-open function is then reported too',
    setup: `CREATE OR REPLACE FUNCTION ${BORN_CLOSED_TRIGGER.fn} RETURNS event_trigger LANGUAGE plpgsql AS $hollow$ BEGIN END $hollow$; ${mkFn}`,
    expect: [
      ['function-public-execute', 'zz_grantguard_f()', 'PUBLIC'],
      ['born-closed-trigger-misconfigured', BC, '-'],
    ],
  },
  {
    name: 'born-closed-trigger-narrowed',
    why: 'present and enabled but no longer covering ALTER … SET SCHEMA public — a presence-only check calls this healthy',
    setup: `DROP EVENT TRIGGER ${BC}; CREATE EVENT TRIGGER ${BC} ON ddl_command_end WHEN TAG IN ('CREATE FUNCTION') EXECUTE FUNCTION ${BORN_CLOSED_TRIGGER.fn};`,
    expect: [['born-closed-trigger-misconfigured', BC, '-']],
  },
]

// ---------------------------------------------------------------------------
function report(rows, label) {
  const f = findings(rows)
  if (!f.length) return
  console.error(`\n${label}`)
  for (const r of f) console.error(`  ${r.kind.padEnd(26)} ${r.object}  [${r.role}]  ${r.detail}`)
}

let failed = 0

// Baseline FIRST: every self-test expectation is a delta on top of it.
const baselineRows = query()
const baseline = new Set(findings(baselineRows).map(key))

if (arg('no-self-test')) {
  console.log('check-relation-grants: SELF-TEST SKIPPED (--no-self-test) — a clean result below proves nothing on its own')
} else {
  for (const c of SELF_TEST_CASES) {
    const rows = query({ setup: c.setup, ...(c.sql ? { sql: c.sql } : {}) })
    const got = findings(rows)
    const base = c.ownBaseline ? new Set() : baseline
    const want = new Set([...base, ...c.expect.map((e) => e.join('\t'))])
    const gotKeys = new Set(got.map(key))
    const missing = [...want].filter((k) => !gotKeys.has(k))
    const extra = [...gotKeys].filter((k) => !want.has(k))
    const detailBad =
      c.detail && !got.some((r) => c.expect.some((e) => key(r) === e.join('\t')) && String(r.detail).includes(c.detail))

    if (missing.length || extra.length || detailBad) {
      failed += 1
      console.error(`\n✗ self-test ${c.name} — ${c.why}`)
      for (const m of missing) console.error(`    NOT REPORTED (the query is blind to this shape): ${m.replace(/\t/g, '  ')}`)
      for (const x of extra) console.error(`    REPORTED BUT NOT EXPECTED: ${x.replace(/\t/g, '  ')}`)
      if (detailBad) console.error(`    detail did not contain ${JSON.stringify(c.detail)}`)
    }
  }
  console.log(
    failed
      ? `\ncheck-relation-grants: ${failed}/${SELF_TEST_CASES.length} self-test cases FAILED — the invariant query cannot be trusted, fix it before reading the result below`
      : `check-relation-grants: self-test ${SELF_TEST_CASES.length}/${SELF_TEST_CASES.length} — every violation shape was manufactured and caught, every control stayed silent`,
  )
}

// ---------------------------------------------------------------------------
// The real check.
// ---------------------------------------------------------------------------
const census = censusOf(baselineRows)
if (!census) {
  console.error('check-relation-grants: the query returned no census row — it did not run as written')
  process.exit(1)
}
console.log(`check-relation-grants: examined ${census.detail}`)
// `views` and `all-granted-pairs` joined this list with the anon zero ratchet:
// they are the two numbers that move if the widened scan set silently narrows
// back to ('r','p','S'), in which case the ratchet would report a clean run over
// every view, matview and foreign table in the schema.
// `view-granted-pairs` joined it with the view read-only ratchet, for the same
// reason and one level finer: `views` counts RELATIONS and stays at 40 even if
// that arm's own relkind filter drifts to nothing, at which point it would report
// a clean run over every view in the schema. Only this number goes to zero with it.
// `table-granted-pairs` joined it with the table verb ratchet: `tables` counts
// relations and `session-granted-pairs` also counts sequences, so neither goes to
// zero if that arm's relkind filter drifts to nothing.
const zero = /(^|\s)(tables|sequences|views|policies|view-granted-pairs|table-granted-pairs|all-granted-pairs|routines)=0(\s|$)/.exec(census.detail)
if (zero) {
  console.error(`check-relation-grants: census reports ${zero[2]}=0 — the scan set is empty, so "no findings" would mean nothing`)
  failed += 1
}
// 🚨 The structural version of the same tripwire, and the stronger one: the
// ratchet's population is a SUPERSET of the conditional arms', so its pair count
// can never be the smaller. Equal is legal (no non-table relation is granted to
// anybody); smaller means the two reads have diverged and the wide one is the
// broken half. A `=0` test cannot catch that — a narrowed wide read still returns
// 190.
const num = (k) => Number((new RegExp(`(?:^|\\s)${k}=(\\d+)(?:\\s|$)`).exec(census.detail) ?? [])[1])
const [narrowPairs, widePairs] = [num('session-granted-pairs'), num('all-granted-pairs')]
if (!Number.isFinite(narrowPairs) || !Number.isFinite(widePairs)) {
  console.error('check-relation-grants: the census no longer reports both pair counts — the tripwire below cannot run')
  failed += 1
} else if (widePairs < narrowPairs) {
  console.error(
    `check-relation-grants: all-granted-pairs=${widePairs} is BELOW session-granted-pairs=${narrowPairs}, which is impossible — ` +
      'the anon ratchet reads a SUPERSET of what the conditional arms read, so its grant read has drifted and the ratchet is measuring less than it claims',
  )
  failed += 1
}

const live = findings(baselineRows)

if (printFindings) {
  for (const r of live.map(key).sort()) console.log(`  '${r.replace(/\t/g, '\\t')}',`)
  process.exit(0)
}

// 🚨 THERE IS NO ALLOWLIST, AND THAT IS THE RATCHET.
// This guard shipped with scripts/lib/relation-grant-baseline.mjs: 176 legacy
// `deny-all-table-granted / anon` findings that predated it, parked because
// closing them was a bulk REVOKE against a live database rather than a drive-by.
// 20260910100000 revoked all 176; production and a from-zero replay then both
// reported ZERO, and the file was deleted in the same PR. An EMPTY baseline file
// would have been strictly worse than none — a place for the next finding to be
// filed instead of fixed — so every finding is now a violation on the day it
// lands, with no count to keep in step and no "stale entry" direction to reason
// about. If a legacy class ever genuinely needs parking again, that is a
// deliberate decision to re-introduce this machinery, not an edit to a list.
if (live.length) {
  console.error(`\nrelation-grant invariant VIOLATED — ${live.length} finding(s):`)
  for (const r of live) console.error(`  ${r.kind.padEnd(26)} ${r.object}  [${r.role}]  ${r.detail}`)
  console.error(`
Five invariants are enforced here.
  1. CONDITIONAL — a relation whose RLS admits no ${SESSION_ROLES.join('/')} rows, or a
     sequence (RLS cannot gate one), must not carry a session-role grant.
  2. THE ${ZERO_GRANT_ROLES.join('/').toUpperCase()} ZERO RATCHET — ${ZERO_GRANT_ROLES.join('/')} must hold NOTHING on ANY relation
     in public, of any relkind. Production and a from-zero replay both measured
     zero on 2026-09-10; an 'anon-granted-relation' finding means that stopped
     being true. A policy does NOT excuse it: a permissive policy naming anon or
     PUBLIC is exactly how eight tables escaped invariant 1 (20260910200000).
  3. VIEWS ARE READ-ONLY — on a view or matview a session role may hold
     ${VIEW_ALLOWED_PRIVILEGES.join('/')} and nothing else ('view-nonselect-granted', 20260922120000).
  4. TABLE VERBS — on a table a session role may hold ${TABLE_ALLOWED_PRIVILEGES.join('/')}
     and nothing else ('table-verb-not-allowed', 20260923120000). TRUNCATE is
     the one table verb RLS does not gate; a policy does not excuse it.
  5. ROUTINES ARE BORN CLOSED — no application routine in public may grant
     EXECUTE to PUBLIC or anon ('function-public-execute' / 'function-anon-execute'),
     and the ${BORN_CLOSED_TRIGGER.name} event trigger must exist, be enabled, cover
     every tag and still revoke PUBLIC in its body ('born-closed-trigger-*', 20260923140000). Grant
     'authenticated' explicitly; never re-grant PUBLIC.
Fix with a migration that REVOKEs — see supabase/migrations/20260909000000_*.sql
for a small one, 20260910100000_*.sql for the 176-table sweep and
20260910200000_*.sql for the eight PUBLIC-policy tables — or, if the
grant is load-bearing, add it to EXCEPTIONS in
scripts/lib/relation-grant-invariant.mjs with the call site that needs it.
There ${EXCEPTIONS.length === 1 ? 'is 1 deliberate exception' : `are ${EXCEPTIONS.length} deliberate exceptions`} today.
There is no baseline file to add it to any more, deliberately.`)
  failed += 1
}

if (failed) process.exit(1)
console.log(
  'check-relation-grants: ✓ invariant holds — zero findings, and no allowlist for one to hide in',
)
