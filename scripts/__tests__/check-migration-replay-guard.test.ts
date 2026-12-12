import { describe, it, expect } from 'vitest'
import { analyzeMigration } from '../check-migration-replay-guard.mjs'

type Problem = { rule: 'A' | 'B' | 'C'; line: number; detail: string }
type Result = { problems: Problem[]; optedOut: boolean }

const analyze = (sql: string, generator = false): Result =>
  analyzeMigration(sql, { generator }) as Result
const rules = (sql: string) => analyze(sql).problems.map((p) => p.rule)
const generatorRules = (src: string) => analyze(src, true).problems.map((p) => p.rule)

// The two shapes that actually took main down, reduced to their structure.

const PROD_KEYED_BEFORE = `
CREATE TEMP TABLE _exit_backfill (ep_id uuid, new_end date) ON COMMIT DROP;
INSERT INTO _exit_backfill VALUES
  ('d78cc20f-c539-40d5-ad0f-486422fc3c2b'::uuid, DATE '2026-01-23'),
  ('c57ed64d-fce3-4af9-bfcd-a691c129b49f'::uuid, DATE '2026-05-08');
DO $$
DECLARE v_missing int;
BEGIN
  SELECT count(*) INTO v_missing
    FROM _exit_backfill b
    LEFT JOIN public.employee_employment_episodes ep ON ep.id = b.ep_id
   WHERE ep.id IS NULL;
  IF v_missing > 0 THEN
    RAISE EXCEPTION 'exit_backfill: % target episode(s) missing', v_missing;
  END IF;
END $$;
`

// The shipped #742 fix: count the targets that DO exist, and bail when none do.
const PROD_KEYED_AFTER = PROD_KEYED_BEFORE.replace(
  'DECLARE v_missing int;',
  'DECLARE v_missing int; v_present int;',
).replace(
  '  IF v_missing > 0 THEN',
  `  SELECT count(*) INTO v_present
     FROM _exit_backfill b
     JOIN public.employee_employment_episodes ep ON ep.id = b.ep_id;
  IF v_present = 0 THEN
    RAISE NOTICE 'none of the target episodes exist — not the production database, skipping';
    RETURN;
  END IF;
  IF v_missing > 0 THEN`,
)

// Same intent, written as an inline subquery instead of a variable.
const PROD_KEYED_AFTER_INLINE = PROD_KEYED_BEFORE.replace(
  '  IF v_missing > 0 THEN',
  `  IF (SELECT count(*) FROM _exit_backfill b
        JOIN public.employee_employment_episodes ep ON ep.id = b.ep_id) = 0 THEN
    RAISE NOTICE 'not the production database, skipping';
    RETURN;
  END IF;
  IF v_missing > 0 THEN`,
)

const EXPECT_EXACTLY_ONE_BEFORE = `
DO $mig$
DECLARE v_matched int; v_updated int;
BEGIN
  SELECT count(*) INTO v_matched
    FROM public.employee_employment_episodes ep
   WHERE ep.end_date IS NULL AND ep.exit_reason IS NOT NULL;

  IF v_matched <> 1 THEN
    RAISE EXCEPTION 'expected exactly 1 closed-but-undated episode, found %', v_matched;
  END IF;

  UPDATE public.employee_employment_episodes SET end_date = now()::date WHERE end_date IS NULL;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> 1 THEN
    RAISE EXCEPTION 'expected to close 1 episode, closed %', v_updated;
  END IF;
END $mig$;
`

const EXPECT_EXACTLY_ONE_AFTER = EXPECT_EXACTLY_ONE_BEFORE.replace(
  '  IF v_matched <> 1 THEN',
  `  IF v_matched = 0 THEN
    RAISE NOTICE 'no target episode present — not the production database, skipping';
    RETURN;
  END IF;
  IF v_matched <> 1 THEN`,
)

describe('rule A — assertions that expect a positive row count', () => {
  it('flags "expected exactly 1, found 0" — the #751 breakage', () => {
    const { problems } = analyze(EXPECT_EXACTLY_ONE_BEFORE)
    expect(problems.map((p) => p.rule)).toEqual(['A', 'A'])
    expect(problems[0].detail).toContain('v_matched <> 1')
    // GET DIAGNOSTICS ROW_COUNT counts data too
    expect(problems[1].detail).toContain('v_updated <> 1')
  })

  it('passes once the zero-count early return is added — the #754 fix', () => {
    expect(rules(EXPECT_EXACTLY_ONE_AFTER)).toEqual([])
  })

  it.each([
    ['v_matched < 1', 'IF v_matched < 1 THEN'],
    ['v_matched = 0', 'IF v_matched = 0 THEN'],
    ['v_matched <= 0', 'IF v_matched <= 0 THEN'],
    ['reversed operands', 'IF 1 <> v_matched THEN'],
  ])('also flags the equivalent form %s', (_label, condition) => {
    expect(rules(EXPECT_EXACTLY_ONE_BEFORE.replace('IF v_matched <> 1 THEN', condition))).toContain(
      'A',
    )
  })

  it('does not flag "expect zero", which is true on an empty database', () => {
    expect(rules(EXPECT_EXACTLY_ONE_BEFORE.replace('<> 1', '<> 0').replace('<> 1', '<> 0'))).toEqual(
      [],
    )
    expect(rules(EXPECT_EXACTLY_ONE_BEFORE.replace('<> 1', '> 0').replace('<> 1', '> 0'))).toEqual(
      [],
    )
  })
})

describe('rule B — repairs keyed to hardcoded production ids', () => {
  it('flags the hardcoded-uuid backfill — the #735 breakage', () => {
    const { problems } = analyze(PROD_KEYED_BEFORE)
    expect(problems.map((p) => p.rule)).toEqual(['B'])
    expect(problems[0].detail).toContain('2 production row ids')
  })

  it('passes once the zero-count early return is added — the #742 fix', () => {
    expect(rules(PROD_KEYED_AFTER)).toEqual([])
  })

  it('accepts the early return written as an inline subquery', () => {
    expect(rules(PROD_KEYED_AFTER_INLINE)).toEqual([])
  })

  it('ignores hardcoded ids when nothing raises — a no-match UPDATE is a harmless no-op', () => {
    expect(
      rules(`UPDATE public.employees SET end_date = DATE '2026-01-23'
             WHERE id = 'd78cc20f-c539-40d5-ad0f-486422fc3c2b'::uuid;`),
    ).toEqual([])
  })

  it('ignores ids that appear only in a comment', () => {
    expect(rules(PROD_KEYED_BEFORE.replace(/^  \('/gm, "-- ('"))).toEqual([])
  })

  it('ignores ids commented out inside the DO block itself', () => {
    expect(
      rules(`
      DO $$
      DECLARE v_n int;
      BEGIN
        -- was keyed to 'd78cc20f-c539-40d5-ad0f-486422fc3c2b' before the rewrite
        SELECT count(*) INTO v_n FROM public.employees WHERE end_date IS NULL;
        IF v_n > 0 THEN
          RAISE EXCEPTION 'still % undated', v_n;
        END IF;
      END $$;`),
    ).toEqual([])
  })
})

describe('shapes that must never be flagged', () => {
  it('a RAISE inside a function body is runtime code, not a replay pre-flight', () => {
    expect(
      rules(`
      CREATE OR REPLACE FUNCTION public.save_dar(p_id uuid) RETURNS void
      LANGUAGE plpgsql SECURITY DEFINER AS $fn$
      DECLARE v_rows int;
      BEGIN
        SELECT count(*) INTO v_rows FROM public.dar_entries WHERE id = p_id;
        IF v_rows <> 1 THEN
          RAISE EXCEPTION 'not authorized';
        END IF;
      END $fn$;`),
    ).toEqual([])
  })

  it('schema assertions over pg_catalog are correct to fire — the replay does build the schema', () => {
    expect(
      rules(`
      DO $$
      DECLARE v_cols int;
      BEGIN
        SELECT count(*) INTO v_cols FROM pg_attribute WHERE attrelid = 'public.employees'::regclass;
        IF v_cols < 5 THEN
          RAISE EXCEPTION 'employees lost columns';
        END IF;
      END $$;`),
    ).toEqual([])
  })

  it('text math over pg_get_functiondef is a schema assertion, not a row count', () => {
    // 20260728000100_reseed_exit_date_and_detach_counters.sql — `v_hits <> 3`
    // looks exactly like the #751 shape but counts substrings in a function body.
    expect(
      rules(`
      DO $mig$
      DECLARE v_def text; v_hits int;
      BEGIN
        v_def := pg_get_functiondef('public._reseed_employees_run'::regproc);
        v_hits := (length(v_def) - length(replace(v_def, 'ELSE NULL END,', ''))) / 14;
        IF v_hits <> 3 THEN
          RAISE EXCEPTION 'expected 3 end_date assignment blocks, found %', v_hits;
        END IF;
      END $mig$;`),
    ).toEqual([])
  })

  it('comparing two counts to each other is zero-safe — both sides are 0 on a replay', () => {
    expect(
      rules(`
      DO $$
      DECLARE v_before int; v_after int;
      BEGIN
        SELECT count(*) INTO v_before FROM public.employees;
        SELECT count(*) INTO v_after  FROM public.employees WHERE end_date IS NULL;
        IF v_after <> v_before THEN
          RAISE EXCEPTION 'row count moved % -> %', v_before, v_after;
        END IF;
      END $$;`),
    ).toEqual([])
  })

  it('a semicolon inside a string literal does not break statement splitting', () => {
    expect(
      rules(`
      DO $$
      DECLARE v_n int;
      BEGIN
        SELECT count(*) INTO v_n FROM public.employees WHERE full_name = 'Cruz; Juan';
        IF v_n > 0 THEN
          RAISE EXCEPTION 'still present';
        END IF;
      END $$;`),
    ).toEqual([])
  })
})

describe('rule C — generators that emit a raising pre-flight', () => {
  // scripts/backfill_exit_dates_2026_07_27.py writes straight into
  // supabase/migrations/ and says "do not hand-edit; re-run to regenerate", so
  // fixing only the .sql leaves the template able to reintroduce the bug.
  const PY_GENERATOR = (preflight: string) => `#!/usr/bin/env python3
"""Backfill the exit dates the reseed dropped. It doesn't touch anything else."""
import pathlib
OUT = pathlib.Path("supabase") / "migrations" / "20260727200000_backfill.sql"

def main(fixes):
    vals = ",\\n  ".join(f"('{'{'}f['ep_id']{'}'}'::uuid)" for f in fixes)
    sql = f"""-- GENERATED — do not hand-edit; re-run the script to regenerate.
CREATE TEMP TABLE _exit_backfill (ep_id uuid) ON COMMIT DROP;
INSERT INTO _exit_backfill VALUES
  {'{'}vals{'}'};

DO $$
DECLARE v_present int; v_missing int;
BEGIN
${preflight}
  SELECT count(*) INTO v_missing
  FROM _exit_backfill b
  LEFT JOIN public.employee_employment_episodes ep ON ep.id = b.ep_id
  WHERE ep.id IS NULL;
  IF v_missing > 0 THEN
    RAISE EXCEPTION 'exit_backfill: % target episode(s) missing', v_missing;
  END IF;
END $$;
"""
    OUT.write_text(sql)
`

  const ESCAPE = `  SELECT count(*) INTO v_present
  FROM _exit_backfill b
  JOIN public.employee_employment_episodes ep ON ep.id = b.ep_id;
  IF v_present = 0 THEN
    RAISE NOTICE 'not the production database, skipping';
    RETURN;
  END IF;
`

  it('flags a generator whose emitted pre-flight has no off-prod escape', () => {
    const { problems } = analyze(PY_GENERATOR(''), true)
    expect(problems.map((p) => p.rule)).toEqual(['C'])
    expect(problems[0].detail).toContain('regenerating')
  })

  it('passes once the emitted SQL carries the escape', () => {
    expect(generatorRules(PY_GENERATOR(ESCAPE))).toEqual([])
  })

  it('finds the embedded SQL despite the host language apostrophes', () => {
    // The docstring's "doesn't" leaves an odd number of quotes; a scanner that
    // pairs them swallows the template and silently reports nothing. This is the
    // bug that made the first generator pass look clean.
    const src = PY_GENERATOR('')
    expect((src.match(/'/g) ?? []).length % 2).toBe(1)
    expect(generatorRules(src)).toEqual(['C'])
  })

  it('leaves a script with no embedded migration SQL alone', () => {
    expect(
      generatorRules(`import x
# a plain helper that RAISE EXCEPTION appears in only as prose
print("nothing to see")`),
    ).toEqual([])
  })

  it('accepts a "# replay-ok:" marker in the generator comment style', () => {
    expect(analyze(`# replay-ok: emits a schema-only migration\n${PY_GENERATOR('')}`, true).optedOut).toBe(
      true,
    )
  })
})

describe('escape hatch', () => {
  it('reports optedOut for a top-level -- replay-ok: comment', () => {
    const result = analyze(`-- replay-ok: asserts the schema, not the data\n${EXPECT_EXACTLY_ONE_BEFORE}`)
    expect(result.optedOut).toBe(true)
    expect(result.problems.length).toBeGreaterThan(0)
  })

  it('requires a reason after the marker', () => {
    expect(analyze(`-- replay-ok:\n${EXPECT_EXACTLY_ONE_BEFORE}`).optedOut).toBe(false)
  })
})

// 🚨 A Postgres block comment is ordinary SQL — five migrations in this tree
// already use one — but `OPT_OUT` accepted only `--`, `#` and `//`. A perfectly
// good `/* replay-ok: <why> */` therefore read as no marker at all, and the
// guard's output was identical either way.
describe('the replay-ok marker — comment spellings', () => {
  const mig = (marker = '') =>
    `${marker}DO $$\nDECLARE v_n int;\nBEGIN\n  SELECT count(*) INTO v_n FROM public.t;\n  IF v_n <> 5 THEN\n    RAISE EXCEPTION 'expected 5, got %', v_n;\n  END IF;\nEND $$;\n`

  it('CONTROL — no marker is not opted out, a -- marker is', () => {
    expect(analyzeMigration(mig()).optedOut).toBe(false)
    expect(analyzeMigration(mig()).problems.length).toBeGreaterThan(0)
    expect(analyzeMigration(mig('-- replay-ok: seeded upstream\n')).optedOut).toBe(true)
  })

  it('accepts a SQL block comment, in both spellings', () => {
    expect(analyzeMigration(mig('/* replay-ok: seeded upstream */\n')).optedOut).toBe(true)
    expect(analyzeMigration(mig('/** replay-ok: seeded upstream */\n')).optedOut).toBe(true)
  })

  // The other half of widening the prefix list: without the `(?!\*\/)`, a
  // reasonless `/* replay-ok: */` satisfies `\S+` with the comment terminator —
  // the exact bug check-action-authz.mjs and check-wide-scope-filters.mjs both
  // shipped, and the reason "reason mandatory" has to be re-tested per guard.
  it('still requires a reason, in every spelling', () => {
    expect(analyzeMigration(mig('-- replay-ok:\n')).optedOut).toBe(false)
    expect(analyzeMigration(mig('/* replay-ok: */\n')).optedOut).toBe(false)
    expect(analyzeMigration(mig('/** replay-ok: */\n')).optedOut).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// CONDITION SPELLINGS — measured 2026-09-07 as CONTROL/ABSENT/EXOTIC triples
// against the real guard. The #1041 audit recorded ONE of these four, and
// recorded it as noise-only; the same blindness runs in BOTH directions, and
// the direction it did not record is the SILENT one.
//
// The guard reads two conditions and they have OPPOSITE polarity:
//
//   • the RETURN's condition (`isEmptyCheck`) is the ESCAPE. Failing to read it
//     means a correctly-written migration is reported — noise, fails LOUD.
//   • the RAISE's condition (`positiveCountAssertions`) is the OFFENCE. Failing
//     to read it means a migration that WILL kill `supabase db reset` on a
//     from-zero replay is passed — the guard prints ✓, fails SILENT, and main
//     goes dark the way it did three times before this guard existed.
//
// `NOT (v > 0)` and `IS DISTINCT FROM` are unremarkable plpgsql that any author
// might write; both were invisible to both readers.
describe('condition spellings the readers could not parse', () => {
  const withGuard = (body: string) => `
DO $$
DECLARE v_matched int;
BEGIN
  SELECT count(*) INTO v_matched FROM public.employees WHERE employee_code = 'X-1';
${body}
END $$;
`
  const ESCAPE = (cond: string) => `  IF ${cond} THEN
    RAISE NOTICE 'not prod, skipping';
    RETURN;
  END IF;
  IF v_matched <> 1 THEN
    RAISE EXCEPTION 'expected exactly 1, found %', v_matched;
  END IF;`
  const ASSERT = (cond: string) => `  IF ${cond} THEN
    RAISE EXCEPTION 'assertion, found %', v_matched;
  END IF;`

  // --- the ESCAPE side (fail LOUD) ---------------------------------------
  it('CONTROL — `v = 0` is an escape, and no escape at all is reported', () => {
    expect(rules(withGuard(ESCAPE('v_matched = 0')))).toEqual([])
    expect(rules(withGuard(ASSERT('v_matched <> 1')))).toEqual(['A'])
  })

  it('reads `IF NOT (v > 0) THEN … RETURN` as an empty check', () => {
    expect(rules(withGuard(ESCAPE('NOT (v_matched > 0)')))).toEqual([])
  })

  it('reads `IF NOT (v >= 1) THEN … RETURN` as an empty check', () => {
    expect(rules(withGuard(ESCAPE('NOT (v_matched >= 1)')))).toEqual([])
  })

  it('reads `IF v <= 0 THEN … RETURN` as an empty check', () => {
    expect(rules(withGuard(ESCAPE('v_matched <= 0')))).toEqual([])
  })

  // NEGATIVE — the escape must stay EXACT. A condition that is false at zero is
  // not an empty check, and reading one as an escape would make this guard
  // silent on the very migrations it exists to catch.
  it('does not read a condition that is FALSE at zero as an empty check', () => {
    expect(rules(withGuard(ESCAPE('v_matched >= 1')))).toEqual(['A'])
    expect(rules(withGuard(ESCAPE('NOT (v_matched = 0)')))).toEqual(['A'])
    expect(rules(withGuard(ESCAPE('v_matched > 0')))).toEqual(['A'])
  })

  // --- the ASSERTION side (fail SILENT) ----------------------------------
  it('CONTROL — `v <> 1` is a positive-count assertion, `v > 5` is not', () => {
    expect(rules(withGuard(ASSERT('v_matched <> 1')))).toEqual(['A'])
    expect(rules(withGuard(ASSERT('v_matched > 5')))).toEqual([])
  })

  it('flags `IF NOT (v > 0) THEN RAISE` — it fires on a from-zero replay', () => {
    expect(rules(withGuard(ASSERT('NOT (v_matched > 0)')))).toEqual(['A'])
  })

  it('flags `IF NOT (v >= 1) THEN RAISE`', () => {
    expect(rules(withGuard(ASSERT('NOT (v_matched >= 1)')))).toEqual(['A'])
  })

  it('flags `IF v IS DISTINCT FROM 1 THEN RAISE` — the <> spelling', () => {
    expect(rules(withGuard(ASSERT('v_matched IS DISTINCT FROM 1')))).toEqual(['A'])
  })

  it('flags `IF v IS NOT DISTINCT FROM 0 THEN RAISE` — the = spelling', () => {
    expect(rules(withGuard(ASSERT('v_matched IS NOT DISTINCT FROM 0')))).toEqual(['A'])
  })

  // NEGATIVE — an assertion that genuinely cannot fire at zero must stay clean,
  // whichever spelling it uses. Over-flagging here is how a guard gets switched
  // off, and `NOT (…)` inverts, it does not simply always match.
  it('does not flag an assertion that is FALSE when the count is zero', () => {
    expect(rules(withGuard(ASSERT('NOT (v_matched = 0)')))).toEqual([])
    expect(rules(withGuard(ASSERT('NOT (v_matched < 3)')))).toEqual([])
    expect(rules(withGuard(ASSERT('v_matched IS NOT DISTINCT FROM 5')))).toEqual([])
    expect(rules(withGuard(ASSERT('v_matched IS DISTINCT FROM 0')))).toEqual([])
  })

  // NEGATIVE — only a DATA count votes. A schema assertion is correct to raise,
  // because the replay really does build the schema.
  it('still ignores a variable that counts SCHEMA objects, in the new spellings', () => {
    const schemaCount = `
DO $$
DECLARE v_fns int;
BEGIN
  SELECT count(*) INTO v_fns FROM pg_proc WHERE proname = 'f';
  IF NOT (v_fns > 0) THEN
    RAISE EXCEPTION 'f() missing';
  END IF;
END $$;
`
    expect(rules(schemaCount)).toEqual([])
  })
})

// `NOT FOUND` was already a rule-A condition (the guard's header lists it) but
// had no test, and the negation rewrite above moved it from the raw condition
// to the unwrapped one — a silent behaviour change if it were wrong. Pinned in
// all three directions.
describe('FOUND, in both polarities', () => {
  const withGuard = (body: string) => `
DO $$
DECLARE v_matched int;
BEGIN
  SELECT count(*) INTO v_matched FROM public.employees WHERE employee_code = 'X-1';
${body}
END $$;
`
  it('flags `IF NOT FOUND THEN RAISE`', () => {
    expect(rules(withGuard(`  IF NOT FOUND THEN\n    RAISE EXCEPTION 'nothing matched';\n  END IF;`))).toEqual(['A'])
  })

  it('flags the parenthesised `IF NOT (FOUND) THEN RAISE`', () => {
    expect(rules(withGuard(`  IF NOT (FOUND) THEN\n    RAISE EXCEPTION 'nothing matched';\n  END IF;`))).toEqual(['A'])
  })

  // NEGATIVE — bare `FOUND` is TRUE only when rows were found, so it cannot
  // fire on a from-zero replay and must not be reported.
  it('does not flag `IF FOUND THEN RAISE`', () => {
    expect(rules(withGuard(`  IF FOUND THEN\n    RAISE EXCEPTION 'unexpected rows';\n  END IF;`))).toEqual([])
  })
})
