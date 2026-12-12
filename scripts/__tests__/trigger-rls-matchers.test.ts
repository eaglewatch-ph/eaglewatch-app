// Unit test for the trigger-RLS guard's matchers
// (`scripts/lib/trigger-rls-matchers.mjs`, used by `npm run lint:trigger-rls`).
//
// **Why this file exists: this guard's bugs are silent by construction.** It
// exists to catch a SECURITY INVOKER trigger function whose write to an
// RLS-enabled, write-policy-less table silently affects zero rows — the
// `awol_auto_offramp` bug that no-opped for three months (PR #1003). A model
// that fails to see a function, a binding, a policy or a write prints the exact
// same "check-trigger-rls-writes: OK" as one that inspected every statement.
//
// So the assertions below are dominated by NEGATIVES: the strings that must NOT
// satisfy each matcher. Two shapes in particular were chosen because getting
// them wrong is *invisible*:
//
//   * `CREATE POLICY … ON t` with **no `FOR` clause defaults to ALL** — it IS a
//     write policy. Reading a missing `FOR` as "not a write policy" makes dozens
//     of safe tables look writeless and buries the real finding in noise (that
//     is exactly what the first run of this guard did, for a different reason).
//   * A `CREATE OR REPLACE FUNCTION` that omits `SECURITY DEFINER` **reverts the
//     function to invoker** — the same reloption-reset trap `check-view-invoker`
//     was written for. The model must REPLACE the entry, never merge into it.
//
// Per `reference_static_guards_fail_silently`: fixing one instance of a
// regex bug does not fix its siblings, and a guard reporting 0 offenders is
// indistinguishable from a broken one. `--stats` / `--reconcile` on the guard
// are the runtime half of that; this file is the static half.

import { describe, it, expect } from 'vitest'
import {
  OPT_OUT,
  splitStatements,
  blankDollarQuoted,
  extractFunctionBody,
  extractWrites,
  parseCreateFunction,
  parseAlterFunctionSecurity,
  parseCreateTrigger,
  parseDropTrigger,
  parseRlsToggle,
  parseCreatePolicy,
  parseDropPolicy,
  buildModel,
  writelessRlsTables,
  findOffenders,
} from '../lib/trigger-rls-matchers.mjs'

describe('splitStatements — dollar-quoting is the whole game', () => {
  it('splits plain statements on top-level semicolons', () => {
    expect(splitStatements('SELECT 1; SELECT 2;')).toEqual(['SELECT 1', 'SELECT 2'])
  })

  it('does NOT split inside a $$ … $$ function body', () => {
    // A plpgsql body is full of semicolons. A naive split shreds every
    // CREATE FUNCTION in the repo into fragments, which makes SECURITY DEFINER
    // (a clause that can sit AFTER the body) unfindable.
    const sql = `CREATE FUNCTION f() RETURNS trigger AS $$ BEGIN a; b; c; END $$ LANGUAGE plpgsql SECURITY DEFINER;`
    const stmts = splitStatements(sql)
    expect(stmts).toHaveLength(1)
    expect(stmts[0]).toContain('SECURITY DEFINER')
  })

  it('does NOT split inside a $tag$ … $tag$ body', () => {
    const sql = `CREATE FUNCTION f() AS $body$ BEGIN x; END $body$; SELECT 2;`
    expect(splitStatements(sql)).toHaveLength(2)
  })

  it('does NOT split on a semicolon inside a string literal', () => {
    expect(splitStatements(`SELECT ';'; SELECT 2;`)).toHaveLength(2)
  })

  it('does NOT treat a $1 positional parameter as a dollar quote', () => {
    // `$1` must not open a quote — if it did, everything after it to EOF is
    // swallowed and the rest of the migration vanishes from the model.
    expect(splitStatements(`SELECT $1; SELECT 2; SELECT 3;`)).toHaveLength(3)
  })

  it('keeps the trailing statement when the file has no final semicolon', () => {
    expect(splitStatements('SELECT 1; SELECT 2')).toHaveLength(2)
  })
})

describe('blankDollarQuoted — the body must not vote on the clauses', () => {
  it('blanks the body but keeps the clauses readable', () => {
    const stmt = `CREATE FUNCTION f() RETURNS trigger AS $$ SELECT 'security definer' $$ LANGUAGE plpgsql`
    const blanked = blankDollarQuoted(stmt)
    expect(blanked).toContain('RETURNS trigger')
    expect(blanked).toContain('LANGUAGE plpgsql')
    expect(/security\s+definer/i.test(blanked)).toBe(false)
  })

  it('preserves length so nothing shifts', () => {
    const stmt = `CREATE FUNCTION f() AS $$ abc $$ LANGUAGE sql`
    expect(blankDollarQuoted(stmt)).toHaveLength(stmt.length)
  })
})

describe('extractWrites — what is NOT a write', () => {
  it('finds the three real write verbs', () => {
    const writes = extractWrites(`
      INSERT INTO public.awol_notices (a) VALUES (1);
      UPDATE awol_cases SET closed_at = now();
      DELETE FROM public.awol_batches WHERE id = 1;
    `)
    expect([...writes].sort()).toEqual(['awol_batches', 'awol_cases', 'awol_notices'])
  })

  // 🚨 These assert the write set is EMPTY, not merely that the interesting
  // table is absent. `.has('awol_cases') === false` passes for the wrong reason
  // in every case below: the regex consumes the keyword AFTER the verb as the
  // table name (`FOR UPDATE OF awol_cases` captures `OF`, not `awol_cases`), so
  // a weak assertion is satisfied by NOT_A_TABLE alone and never exercises the
  // look-behind at all. Mutation-tested: deleting the look-behind must turn
  // at least one of these red.
  it('does NOT treat SELECT … FOR UPDATE as a write', () => {
    expect(extractWrites(`SELECT id FROM awol_cases FOR UPDATE`).size).toBe(0)
    expect(extractWrites(`SELECT id FROM awol_cases FOR UPDATE NOWAIT`).size).toBe(0)
  })

  it('does NOT treat FOR UPDATE OF <table> as a write on that table', () => {
    expect(extractWrites(`SELECT 1 FROM a, awol_cases FOR UPDATE OF awol_cases`).size).toBe(0)
  })

  it('does NOT treat ON CONFLICT DO UPDATE SET as a second write', () => {
    const writes = extractWrites(`INSERT INTO dtr_entries VALUES (1) ON CONFLICT DO UPDATE SET x = 1`)
    expect([...writes]).toEqual(['dtr_entries'])
  })

  it('does NOT treat trigger-timing or FK-action clauses as writes', () => {
    // `BEFORE UPDATE ON x` is the case the look-behind actually earns its keep
    // on: the regex captures `ON`, which is NOT in NOT_A_TABLE, so without the
    // look-behind the set comes back as `['on']` instead of empty.
    expect([...extractWrites(`CREATE TRIGGER t BEFORE UPDATE ON awol_cases`)]).toEqual([])
    expect([...extractWrites(`CREATE TRIGGER t AFTER UPDATE ON employees`)]).toEqual([])
    expect([...extractWrites(`REFERENCES employees(id) ON UPDATE CASCADE`)]).toEqual([])
  })

  it('does NOT match an identifier that merely starts with a verb', () => {
    // `updated_at`, `update_reason`, `deleted_at` must be invisible — the `\\s+`
    // after the keyword is what makes this unambiguous. (A trailing `\\b` is how
    // `min-h-[44px]` shipped dead for months.)
    expect(extractWrites(`NEW.updated_at := now(); v := OLD.update_reason;`).size).toBe(0)
    expect(extractWrites(`SELECT deleted_at FROM t`).size).toBe(0)
  })

  it('treats public.t and bare t as the same table', () => {
    expect([...extractWrites(`UPDATE public.awol_cases SET a=1; UPDATE awol_cases SET b=2;`)]).toEqual([
      'awol_cases',
    ])
  })

  it('is case-insensitive', () => {
    expect(extractWrites(`update Awol_Cases set a=1`).has('awol_cases')).toBe(true)
  })

  it('returns nothing for a body that only assigns to NEW', () => {
    expect(extractWrites(`BEGIN NEW.updated_at := now(); RETURN NEW; END`).size).toBe(0)
  })
})

describe('parseCreateFunction', () => {
  it('reads SECURITY DEFINER placed AFTER the body', () => {
    const fn = parseCreateFunction(
      `CREATE OR REPLACE FUNCTION public.f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN END $$ SECURITY DEFINER`,
    )
    expect(fn?.securityDefiner).toBe(true)
  })

  it('reads SECURITY DEFINER placed BEFORE the body', () => {
    const fn = parseCreateFunction(
      `CREATE FUNCTION public.f() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$ BEGIN END $$`,
    )
    expect(fn?.securityDefiner).toBe(true)
  })

  it('does NOT read SECURITY DEFINER out of the function BODY', () => {
    // A body containing the literal text (nested dynamic DDL, or a RAISE NOTICE
    // quoting this very rule) must not silence a real finding.
    const fn = parseCreateFunction(
      `CREATE FUNCTION public.f() RETURNS trigger AS $$ BEGIN RAISE NOTICE 'use SECURITY DEFINER'; END $$ LANGUAGE plpgsql`,
    )
    expect(fn?.securityDefiner).toBe(false)
  })

  it('flags RETURNS trigger only, not other return types', () => {
    expect(parseCreateFunction(`CREATE FUNCTION f() RETURNS void AS $$ $$`)?.isTrigger).toBe(false)
    expect(parseCreateFunction(`CREATE FUNCTION f() RETURNS TRIGGER AS $$ $$`)?.isTrigger).toBe(true)
  })

  it('returns null for statements that are not a CREATE FUNCTION', () => {
    expect(parseCreateFunction(`SELECT create_function_like_name()`)).toBeNull()
    expect(parseCreateFunction(`COMMENT ON FUNCTION f() IS 'create function'`)).toBeNull()
  })
})

describe('parseAlterFunctionSecurity — the other way to flip the flag', () => {
  it('reads ALTER FUNCTION … SECURITY DEFINER', () => {
    expect(parseAlterFunctionSecurity(`ALTER FUNCTION public.f() SECURITY DEFINER`)).toEqual({
      name: 'f',
      securityDefiner: true,
    })
  })

  it('reads ALTER FUNCTION … SECURITY INVOKER (which re-opens the hole)', () => {
    expect(parseAlterFunctionSecurity(`ALTER FUNCTION public.f() SECURITY INVOKER`)?.securityDefiner).toBe(
      false,
    )
  })

  it('does NOT match an ALTER FUNCTION with no security clause', () => {
    expect(parseAlterFunctionSecurity(`ALTER FUNCTION public.f() SET search_path = public`)).toBeNull()
  })
})

describe('parseCreateTrigger / parseDropTrigger', () => {
  it('reads the modern EXECUTE FUNCTION form', () => {
    expect(
      parseCreateTrigger(`CREATE TRIGGER t AFTER UPDATE ON public.employees FOR EACH ROW EXECUTE FUNCTION public.f()`),
    ).toEqual({ trigger: 't', table: 'employees', fn: 'f' })
  })

  it('reads the legacy EXECUTE PROCEDURE form', () => {
    // Omitting this drops every pre-PG11 trigger from the model, and a model
    // that loses a binding turns a real finding into a clean run.
    expect(
      parseCreateTrigger(`CREATE TRIGGER t BEFORE INSERT ON employees FOR EACH ROW EXECUTE PROCEDURE f()`)?.fn,
    ).toBe('f')
  })

  it('reads a CONSTRAINT TRIGGER', () => {
    expect(
      parseCreateTrigger(
        `CREATE CONSTRAINT TRIGGER t AFTER INSERT ON employees DEFERRABLE FOR EACH ROW EXECUTE FUNCTION f()`,
      )?.fn,
    ).toBe('f')
  })

  it('parses DROP TRIGGER', () => {
    expect(parseDropTrigger(`DROP TRIGGER IF EXISTS t ON public.employees`)).toEqual({
      trigger: 't',
      table: 'employees',
    })
  })
})

describe('parseRlsToggle', () => {
  it('reads ENABLE and DISABLE', () => {
    expect(parseRlsToggle(`ALTER TABLE public.t ENABLE ROW LEVEL SECURITY`)).toEqual({
      table: 't',
      enabled: true,
    })
    expect(parseRlsToggle(`ALTER TABLE t DISABLE ROW LEVEL SECURITY`)?.enabled).toBe(false)
  })

  it('does NOT match FORCE ROW LEVEL SECURITY', () => {
    // FORCE is a third verb: it makes RLS apply to the owner too, but neither
    // enables nor disables the bit this rule keys on. Reading it as "disable"
    // would silently drop a table out of scope.
    expect(parseRlsToggle(`ALTER TABLE t FORCE ROW LEVEL SECURITY`)).toBeNull()
  })

  it('does NOT match an unrelated ALTER TABLE', () => {
    expect(parseRlsToggle(`ALTER TABLE t ADD COLUMN row_level_security text`)).toBeNull()
  })
})

describe('parseCreatePolicy — a missing FOR means ALL', () => {
  it('treats a policy with NO FOR clause as a WRITE policy', () => {
    // 🚨 The headline negative. `CREATE POLICY … ON t USING (…)` defaults to
    // FOR ALL. Reading it as non-write makes safe tables look writeless.
    expect(parseCreatePolicy(`CREATE POLICY p ON public.t USING (true)`)?.isWrite).toBe(true)
  })

  it('treats FOR SELECT as NOT a write policy', () => {
    expect(parseCreatePolicy(`CREATE POLICY p ON t FOR SELECT USING (true)`)?.isWrite).toBe(false)
  })

  it('treats FOR ALL / INSERT / UPDATE / DELETE as write policies', () => {
    for (const cmd of ['ALL', 'INSERT', 'UPDATE', 'DELETE']) {
      expect(parseCreatePolicy(`CREATE POLICY p ON t FOR ${cmd} USING (true)`)?.isWrite).toBe(true)
    }
  })

  it('does NOT let the word "for" inside a USING expression reclassify a SELECT policy', () => {
    const pol = parseCreatePolicy(
      `CREATE POLICY p ON t FOR SELECT USING (x IN (SELECT y FROM z WHERE label = 'for update'))`,
    )
    expect(pol?.isWrite).toBe(false)
  })

  it('parses DROP POLICY', () => {
    expect(parseDropPolicy(`DROP POLICY IF EXISTS p ON public.t`)).toEqual({ policy: 'p', table: 't' })
  })
})

describe('extractFunctionBody', () => {
  it('returns the dollar-quoted region only', () => {
    expect(extractFunctionBody(`CREATE FUNCTION f() AS $$ BODY $$ LANGUAGE sql`).trim()).toBe('BODY')
  })

  it('returns empty string when there is no body', () => {
    expect(extractFunctionBody(`ALTER TABLE t ENABLE ROW LEVEL SECURITY`)).toBe('')
  })
})

// ---------------------------------------------------------------------------
// The model as a whole — replay semantics. These are the assertions that would
// have caught the real bug, so they use its real shape.
// ---------------------------------------------------------------------------

const RLS_ON = `ALTER TABLE public.awol_cases ENABLE ROW LEVEL SECURITY;`
const SELECT_ONLY_POLICY = `CREATE POLICY awol_cases_read ON public.awol_cases FOR SELECT TO authenticated USING (true);`
const INVOKER_FN = `
CREATE OR REPLACE FUNCTION public.awol_auto_offramp() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  UPDATE public.awol_cases SET closed_at = now() WHERE employee_id = NEW.id;
  RETURN NEW;
END $$;`
const BIND = `CREATE TRIGGER awol_auto_offramp_trg AFTER UPDATE ON public.employees FOR EACH ROW EXECUTE FUNCTION public.awol_auto_offramp();`

const mig = (file: string, sql: string) => ({ file, sql })

describe('buildModel + findOffenders — the #1003 bug, reproduced', () => {
  it('flags an invoker trigger writing an RLS table that has only a SELECT policy', () => {
    const model = buildModel([mig('001.sql', RLS_ON + SELECT_ONLY_POLICY + INVOKER_FN + BIND)])
    expect(writelessRlsTables(model).has('awol_cases')).toBe(true)
    const found = findOffenders(model)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ fn: 'awol_auto_offramp', table: 'awol_cases' })
  })

  it('does NOT flag it once the function is SECURITY DEFINER', () => {
    const fixed = INVOKER_FN.replace('LANGUAGE plpgsql', 'LANGUAGE plpgsql SECURITY DEFINER')
    const model = buildModel([mig('001.sql', RLS_ON + SELECT_ONLY_POLICY + fixed + BIND)])
    expect(findOffenders(model)).toHaveLength(0)
  })

  it('does NOT flag it when the table has an UPDATE policy', () => {
    const withWrite = `CREATE POLICY awol_cases_write ON public.awol_cases FOR UPDATE TO authenticated USING (true);`
    const model = buildModel([mig('001.sql', RLS_ON + SELECT_ONLY_POLICY + withWrite + INVOKER_FN + BIND)])
    expect(writelessRlsTables(model).has('awol_cases')).toBe(false)
    expect(findOffenders(model)).toHaveLength(0)
  })

  it('does NOT flag it when RLS is not enabled at all', () => {
    const model = buildModel([mig('001.sql', SELECT_ONLY_POLICY + INVOKER_FN + BIND)])
    expect(findOffenders(model)).toHaveLength(0)
  })

  it('does NOT flag a function that is never bound as a trigger', () => {
    const model = buildModel([mig('001.sql', RLS_ON + SELECT_ONLY_POLICY + INVOKER_FN)])
    expect(findOffenders(model)).toHaveLength(0)
  })

  it('does NOT flag it after the trigger is dropped', () => {
    const drop = `DROP TRIGGER awol_auto_offramp_trg ON public.employees;`
    const model = buildModel([mig('001.sql', RLS_ON + SELECT_ONLY_POLICY + INVOKER_FN + BIND), mig('002.sql', drop)])
    expect(findOffenders(model)).toHaveLength(0)
  })
})

describe('buildModel — replay: later migrations supersede earlier ones', () => {
  it('a CREATE OR REPLACE that OMITS SECURITY DEFINER reverts the function to invoker', () => {
    // The reloption-reset trap, in function form. If the model merged instead of
    // replacing, a function silently downgraded back to invoker would read as
    // still-fixed — the exact regression check-view-invoker exists for.
    const definer = INVOKER_FN.replace('LANGUAGE plpgsql', 'LANGUAGE plpgsql SECURITY DEFINER')
    const model = buildModel([
      mig('001.sql', RLS_ON + SELECT_ONLY_POLICY + definer + BIND),
      mig('002.sql', INVOKER_FN),
    ])
    expect(findOffenders(model)).toHaveLength(1)
  })

  it('an ALTER FUNCTION … SECURITY DEFINER clears an earlier finding', () => {
    const model = buildModel([
      mig('001.sql', RLS_ON + SELECT_ONLY_POLICY + INVOKER_FN + BIND),
      mig('002.sql', `ALTER FUNCTION public.awol_auto_offramp() SECURITY DEFINER;`),
    ])
    expect(findOffenders(model)).toHaveLength(0)
  })

  it('DROPPING the only write policy re-opens the finding', () => {
    const writePol = `CREATE POLICY awol_cases_write ON public.awol_cases FOR UPDATE USING (true);`
    const model = buildModel([
      mig('001.sql', RLS_ON + writePol + INVOKER_FN + BIND),
      mig('002.sql', `DROP POLICY awol_cases_write ON public.awol_cases;`),
    ])
    expect(findOffenders(model)).toHaveLength(1)
  })

  it('DISABLE ROW LEVEL SECURITY clears the finding', () => {
    const model = buildModel([
      mig('001.sql', RLS_ON + SELECT_ONLY_POLICY + INVOKER_FN + BIND),
      mig('002.sql', `ALTER TABLE public.awol_cases DISABLE ROW LEVEL SECURITY;`),
    ])
    expect(findOffenders(model)).toHaveLength(0)
  })

  it('ignores everything inside a SQL comment', () => {
    const commented = `-- ${INVOKER_FN.replace(/\n/g, ' ')}\n/* ${BIND} */`
    const model = buildModel([mig('001.sql', RLS_ON + SELECT_ONLY_POLICY + commented)])
    expect(model.functions.size).toBe(0)
    expect(findOffenders(model)).toHaveLength(0)
  })
})

describe('the guard opt-out marker', () => {
  // Mirrors the regex in check-trigger-rls-writes.mjs. Four sibling guards
  // shipped a reasonless opt-out that was satisfied by the comment terminator
  // (#962) — `/* authz-ok: */` marked an ungated action as reviewed.
  const OPT_OUT = /--\s*trigger-rls-ok:\s*(?!\s*$)(\S[^\n]*)/i

  it('accepts a marker WITH a reason', () => {
    expect(OPT_OUT.exec('-- trigger-rls-ok: writes are service-role only')?.[1]).toBe(
      'writes are service-role only',
    )
  })

  it('does NOT accept a marker with no reason', () => {
    expect(OPT_OUT.test('-- trigger-rls-ok:')).toBe(false)
    expect(OPT_OUT.test('-- trigger-rls-ok:   \n')).toBe(false)
  })
})

// 🚨 `-- trigger-rls-ok: <why>` was the only spelling `OPT_OUT` could see, so a
// reasoned opt-out written as an ordinary SQL block comment read as no marker
// and the function stayed flagged — the guard's output identical either way.
// The regex lives in the matcher module rather than the guard script purely so
// this test can reach it; importing the script would run the whole check.
describe('OPT_OUT — the trigger-rls-ok marker', () => {
  const reason = (sql: string) => {
    const m = OPT_OUT.exec(sql)
    return m ? m[1].replace(/\s*\*\/\s*$/, '').trim() : null
  }

  it('CONTROL — reads a -- marker, and finds nothing when there is none', () => {
    expect(reason('-- trigger-rls-ok: service-role only\nCREATE FUNCTION f()')).toBe('service-role only')
    expect(reason('CREATE FUNCTION f()')).toBeNull()
  })

  it('accepts a block comment, and does not keep its terminator in the reason', () => {
    expect(reason('/* trigger-rls-ok: service-role only */\nCREATE FUNCTION f()')).toBe('service-role only')
    expect(reason('/** trigger-rls-ok: service-role only */\nCREATE FUNCTION f()')).toBe('service-role only')
  })

  it('still requires a reason, in every spelling', () => {
    expect(reason('-- trigger-rls-ok:\nCREATE FUNCTION f()')).toBeNull()
    expect(reason('/* trigger-rls-ok: */\nCREATE FUNCTION f()')).toBeNull()
  })

  // `[ \t]` rather than `\s`: a `\s` after the colon spans the newline, so a
  // marker with its reason on the NEXT line would silently adopt that line as
  // its reason — including a line that is not a comment at all.
  it('does not absorb the following line as its reason', () => {
    expect(reason('-- trigger-rls-ok:\nDROP TABLE users;')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// QUOTED SCHEMA — `"public"."t"`.
//
// Found 2026-09-07 by running the real guard over CONTROL / ABSENT / EXOTIC
// fixture triples (the #1041 audit listed this shape as fail-LOUD; measurement
// says it is fail-SILENT, which is the opposite polarity and the dangerous one).
//
// `IDENT` was `(?:[a-z_][a-z0-9_$]*\.)?"?[a-z_][a-z0-9_$]*"?` — the schema
// alternative is UNQUOTED-only, so against `"public"."awol_cases"` the pattern
// matches just `"public"` and stops at the dot. Every parser below then either
// returns null or records the table as `public`:
//
//   • ALTER TABLE "public"."t" ENABLE RLS  -> not parsed  -> t never enters
//     rlsEnabled, so no finding on t is possible at all;
//   • UPDATE "public"."t" inside a body    -> recorded as a write to `public`;
//   • CREATE TRIGGER … ON "public"."t"     -> not parsed  -> the binding is
//     lost, and findOffenders only walks BOUND functions.
//
// Each of those makes a real invoker-trigger-writes-to-a-writeless-RLS-table
// finding vanish with the guard still printing OK — the exact shape this guard
// exists to catch, spelled the way pg_dump and the Supabase SQL editor spell it.
// `CREATE POLICY … ON "public"."t"` is the one that fails LOUD instead: the
// policy is filed under `public`, so `t` reads as writeless and a
// correctly-policied table is reported.
//
// Nothing in supabase/migrations/ uses this spelling today (verified), so the
// fix is purely additive on the live corpus — it is the NEXT migration written
// in the Supabase SQL editor that would have gone unjudged.
describe('quoted-schema identifiers — `"public"."t"`', () => {
  it('CONTROL — the unquoted spellings are parsed (the detector works at all)', () => {
    expect(parseRlsToggle('alter table public.t enable row level security'))
      .toEqual({ table: 't', enabled: true })
    expect([...extractWrites('begin update public.t set a = 1; end')]).toEqual(['t'])
    expect(parseCreateTrigger('create trigger g after insert on public.t for each row execute function public.f()'))
      .toEqual({ trigger: 'g', table: 't', fn: 'f' })
    expect(parseCreateFunction('create function public.f() returns trigger as $$ begin end $$')?.name).toBe('f')
    expect(parseCreatePolicy('create policy p on public.t for all using (true)'))
      .toEqual({ policy: 'p', table: 't', isWrite: true })
  })

  it('reads a quoted schema in ALTER TABLE … ROW LEVEL SECURITY', () => {
    expect(parseRlsToggle('alter table "public"."t" enable row level security'))
      .toEqual({ table: 't', enabled: true })
    expect(parseRlsToggle('alter table "public"."t" disable row level security'))
      .toEqual({ table: 't', enabled: false })
  })

  it('reads a quoted schema on a write target', () => {
    expect([...extractWrites('begin update "public"."t" set a = 1; end')]).toEqual(['t'])
    expect([...extractWrites('begin insert into "public"."t" (a) values (1); end')]).toEqual(['t'])
    expect([...extractWrites('begin delete from "public"."t" where a = 1; end')]).toEqual(['t'])
  })

  it('reads a quoted schema in CREATE TRIGGER — both the host table and the function', () => {
    expect(
      parseCreateTrigger('create trigger g after insert on "public"."t" for each row execute function "public"."f"()'),
    ).toEqual({ trigger: 'g', table: 't', fn: 'f' })
  })

  it('reads a quoted schema in CREATE FUNCTION / ALTER FUNCTION / DROP FUNCTION', () => {
    expect(parseCreateFunction('create function "public"."f"() returns trigger as $$ begin end $$')?.name).toBe('f')
    expect(parseAlterFunctionSecurity('alter function "public"."f"() security definer'))
      .toEqual({ name: 'f', securityDefiner: true })
  })

  it('reads a quoted schema in CREATE POLICY / DROP POLICY / DROP TRIGGER', () => {
    expect(parseCreatePolicy('create policy p on "public"."t" for all using (true)'))
      .toEqual({ policy: 'p', table: 't', isWrite: true })
    expect(parseDropPolicy('drop policy p on "public"."t"')).toEqual({ policy: 'p', table: 't' })
    expect(parseDropTrigger('drop trigger g on "public"."t"')).toEqual({ trigger: 'g', table: 't' })
  })

  // The integration arm: the whole model, end to end, on the offending shape.
  const offender = (q: (s: string) => string) => `
    create table ${q('public.t')} (id uuid primary key, note text);
    alter table ${q('public.t')} enable row level security;
    create or replace function ${q('public.f')}()
    returns trigger language plpgsql as $$
    begin
      update ${q('public.t')} set note = 'x' where id = new.id;
      return new;
    end;
    $$;
    create trigger g after insert on ${q('public.t')}
    for each row execute function ${q('public.f')}();
  `
  const plain = (s: string) => s
  const quoted = (s: string) => s.split('.').map((p) => `"${p}"`).join('.')

  it('finds the offender whichever way the identifiers are quoted', () => {
    for (const q of [plain, quoted]) {
      const model = buildModel([{ file: 'm.sql', sql: offender(q) }])
      expect([...writelessRlsTables(model)]).toContain('t')
      expect(findOffenders(model).map((o) => `${o.fn}/${o.table}`)).toEqual(['f/t'])
    }
  })

  // The loud half of the same defect: a policy filed under `public` leaves the
  // real table looking writeless.
  it('does not report a table whose write policy is written with a quoted schema', () => {
    const sql = `
      create table public.t (id uuid primary key);
      alter table public.t enable row level security;
      create policy p on "public"."t" for all using (true) with check (true);
    `
    expect([...writelessRlsTables(buildModel([{ file: 'm.sql', sql }]))]).not.toContain('t')
  })

  // NEGATIVE — the widened identifier must not start matching things that are
  // not schema-qualified names.
  it('does not conflate a bare quoted name with a schema-qualified one', () => {
    expect(parseRlsToggle('alter table "t" enable row level security'))
      .toEqual({ table: 't', enabled: true })
    expect(parseRlsToggle('alter table public.other enable row level security'))
      .toEqual({ table: 'other', enabled: true })
  })
})

// ---------------------------------------------------------------------------
// QUOTED POLICY NAMES — the LIVE instance of the same `IDENT` defect.
//
// The audit shape above (a quoted SCHEMA) has zero instances in this tree. The
// identical weakness in `IDENT` — a quoted name was matched as `"?<bare>"?`, so
// only a name that is ALSO a legal bare identifier could be read — has **189**:
// this repo names policies `"clients: admin write"`, and the colon and space
// made every one of them unparseable. `parseCreatePolicy` returned null, the
// table gained no write policy, and 55 correctly-policied tables read as
// writeless.
//
// That is what `writePolicyOutOfBand` in trigger-rls-oob.json was suppressing.
// Its own header says an entry there "creates a permanent blind spot" and that
// the objects "no migration declares" — but a migration declares every one of
// them; the matcher just could not read the declaration. All 55 entries are
// removed with this fix, and the model's writeless set is unchanged (52).
describe('quoted policy names — `"clients: admin write"`', () => {
  it('CONTROL — a bare policy name is read', () => {
    expect(parseCreatePolicy('create policy clients_admin_write on public.clients for all using (true)'))
      .toEqual({ policy: 'clients_admin_write', table: 'clients', isWrite: true })
  })

  it('reads a quoted name containing a colon and spaces', () => {
    expect(parseCreatePolicy('create policy "clients: admin write" on public.clients for all using (true)'))
      .toEqual({ policy: 'clients: admin write', table: 'clients', isWrite: true })
  })

  it('reads the matching DROP POLICY, so a dropped policy still un-registers', () => {
    const sql = `
      create table public.t (id uuid primary key);
      alter table public.t enable row level security;
      create policy "t: admin write" on public.t for all using (true);
    `
    expect([...writelessRlsTables(buildModel([{ file: 'a.sql', sql }]))]).not.toContain('t')
    const dropped = `${sql}\ndrop policy "t: admin write" on public.t;`
    expect([...writelessRlsTables(buildModel([{ file: 'a.sql', sql: dropped }]))]).toContain('t')
  })

  // NEGATIVE — a FOR SELECT policy is still not a write policy, whatever its
  // name looks like. Reading more names must not reclassify any of them.
  it('does not turn a quoted-name SELECT policy into a write policy', () => {
    expect(parseCreatePolicy('create policy "clients: authenticated read" on public.clients for select using (true)'))
      .toEqual({ policy: 'clients: authenticated read', table: 'clients', isWrite: false })
  })

  // NEGATIVE — the quoted alternative must not run past the closing quote and
  // swallow the rest of the statement.
  it('stops the quoted name at its closing quote', () => {
    expect(parseCreatePolicy('create policy "a" on "b" for all using (true)'))
      .toEqual({ policy: 'a', table: 'b', isWrite: true })
  })
})
