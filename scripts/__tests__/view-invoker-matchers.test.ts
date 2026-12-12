// Unit test for the view-invoker guard's matchers
// (`scripts/lib/view-invoker-matchers.mjs`, used by `npm run lint:invoker`).
//
// **Why this file exists: this guard's bugs are silent by construction.** A
// matcher that fails to see a `CREATE VIEW` at all prints the exact same
// "check-view-invoker: OK" as a guard that inspected every statement — the
// same failure shape `tap-target-matchers.test.ts` was written to pin. THREE
// regressions of that one shape have now shipped in `stripSqlComments` alone,
// so the shapes are table-driven at the bottom of this file ("the stripper
// family") — add a ROW there rather than a one-off test, and keep all three
// arms (CONTROL / HIDDEN / TRAILING). The first two, found while writing this
// file:
//
//   1. The old comment stripper (`sql.replace(/--[^\n]*/g, '')`) was blind to
//      string literals — a `--` inside a `'...'` DEFAULT value on the same
//      line as a `CREATE VIEW` blanked the view along with it, hiding it from
//      the scan entirely (a missing `security_invoker` would ship undetected).
//   2. The block-comment strip did not handle nesting — Postgres comments
//      DO nest, and closing on the first `*/` resurrects the tail of a
//      genuinely commented-out `CREATE VIEW` as live code.
//   3. (PR #1073) The dollar-quote branch SKIPPED the body instead of
//      stripping it, so a `--` comment inside a `DO $tag$ … $tag$` block was
//      never blanked. The prose in one — "a CREATE OR REPLACE VIEW drops the
//      option silently" — was scanned as real DDL and failed a migration
//      containing no view DDL at all.
//
// So the assertions below are dominated by NEGATIVES — the strings that must
// NOT satisfy each matcher, or must NOT be seen at all.

import { describe, it, expect } from 'vitest'
import {
  stripSqlComments,
  findCreateViews,
  extractOptionsRegion,
  alterSetsInvoker,
  securityInvokerValue,
  analyzeMigrationSql,
} from '../lib/view-invoker-matchers.mjs'

describe('analyzeMigrationSql — the happy paths', () => {
  it('passes a CREATE OR REPLACE VIEW that restates security_invoker', () => {
    const sql = `CREATE OR REPLACE VIEW public.v_x WITH (security_invoker = true) AS SELECT 1;`
    const [r] = analyzeMigrationSql(sql)
    expect(r).toMatchObject({ viewName: 'public.v_x', ok: true, reason: '' })
  })

  it('fails the same statement without the option', () => {
    const sql = `CREATE OR REPLACE VIEW public.v_x AS SELECT 1;`
    const [r] = analyzeMigrationSql(sql)
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('CREATE VIEW public.v_x without WITH (security_invoker = true)')
    expect(r.reason).toContain('RLS bypass; advisor lint 0010')
  })
})

describe('CREATE MATERIALIZED VIEW must not be matched at all', () => {
  // A materialized view can't take security_invoker — matching it here would
  // either false-positive-fail every one in the tree, or (worse) a matcher
  // bug that half-matches it could silently misjudge the option region.
  it('produces zero findings for a materialized view missing the option', () => {
    expect(analyzeMigrationSql(`CREATE MATERIALIZED VIEW mv_x AS SELECT 1;`)).toEqual([])
  })

  it('produces zero findings even when a real CREATE VIEW follows in the same file', () => {
    const sql = `
      CREATE MATERIALIZED VIEW mv_x AS SELECT 1;
      CREATE OR REPLACE VIEW v_y WITH (security_invoker = true) AS SELECT 1;
    `
    const results = analyzeMigrationSql(sql)
    expect(results).toHaveLength(1)
    expect(results[0].viewName).toBe('v_y')
  })

  it('findCreateViews itself never matches "materialized"', () => {
    expect(findCreateViews('CREATE MATERIALIZED VIEW mv_x AS SELECT 1;')).toEqual([])
  })
})

describe('same-file ALTER VIEW … SET (security_invoker) satisfies the CREATE', () => {
  it('when the ALTER sits AFTER the CREATE', () => {
    const sql = `
      CREATE OR REPLACE VIEW v_x AS SELECT 1;
      ALTER VIEW v_x SET (security_invoker = true);
    `
    const [r] = analyzeMigrationSql(sql)
    expect(r.ok).toBe(true)
  })

  it('when the ALTER sits BEFORE the CREATE', () => {
    const sql = `
      ALTER VIEW v_x SET (security_invoker = true);
      CREATE OR REPLACE VIEW v_x AS SELECT 1;
    `
    const [r] = analyzeMigrationSql(sql)
    expect(r.ok).toBe(true)
  })

  it('does not fire without any ALTER present', () => {
    expect(alterSetsInvoker('CREATE OR REPLACE VIEW v_x AS SELECT 1;', 'v_x')).toBe(false)
  })
})

describe('view-name resolution — schema, quoting, and cross-view isolation', () => {
  it('a schema-qualified CREATE is satisfied by a same-file bare ALTER', () => {
    const sql = `
      CREATE OR REPLACE VIEW public.v_x AS SELECT 1;
      ALTER VIEW v_x SET (security_invoker = true);
    `
    expect(analyzeMigrationSql(sql)[0].ok).toBe(true)
  })

  it('a quoted CREATE is satisfied by a schema-qualified ALTER', () => {
    const sql = `
      CREATE OR REPLACE VIEW "v_x" AS SELECT 1;
      ALTER VIEW public.v_x SET (security_invoker = true);
    `
    expect(analyzeMigrationSql(sql)[0].ok).toBe(true)
  })

  it('an ALTER on a DIFFERENT view does NOT satisfy this CREATE', () => {
    const sql = `
      CREATE OR REPLACE VIEW v_x AS SELECT 1;
      ALTER VIEW v_other SET (security_invoker = true);
    `
    expect(analyzeMigrationSql(sql)[0].ok).toBe(false)
  })

  it('a bare name that differs from the view (not just its schema) does not match', () => {
    // alterSetsInvoker matches on the BARE tail by design (schema-qualification
    // on either side is allowed) — but a genuinely different bare name must not.
    expect(alterSetsInvoker('ALTER VIEW v_x_other SET (security_invoker = true);', 'v_x')).toBe(false)
  })
})

describe('commented-out DDL must not be flagged', () => {
  it('a line-commented CREATE VIEW produces no finding', () => {
    expect(analyzeMigrationSql(`-- CREATE VIEW v_x AS SELECT 1;`)).toEqual([])
  })

  it('a block-commented CREATE VIEW produces no finding', () => {
    expect(analyzeMigrationSql(`/* CREATE VIEW v_x AS SELECT 1; */`)).toEqual([])
  })

  it('a NESTED block comment does not resurrect the CREATE VIEW inside it', () => {
    // Regression: `/\/\*[\s\S]*?\*\//` closes on the FIRST `*/`, so
    // `/* outer /* inner */ CREATE VIEW v_x AS SELECT 1; */` used to leave
    // ` CREATE VIEW v_x AS SELECT 1; */` live — a genuinely commented-out
    // statement got judged (and could be flagged) as real DDL.
    const sql = `/* outer /* inner */ CREATE OR REPLACE VIEW v_x AS SELECT 1; */`
    expect(analyzeMigrationSql(sql)).toEqual([])
  })
})

describe('stripSqlComments — string-literal awareness', () => {
  it('does not treat -- inside a single-quoted string as a comment start', () => {
    // Regression: the old whole-file `--` strip blanked from the FIRST `--`
    // to end of line — including a live CREATE VIEW sharing that line.
    const sql =
      `CREATE TABLE t (note text DEFAULT 'foo -- bar'); ` +
      `CREATE OR REPLACE VIEW v_x WITH (security_invoker = true) AS SELECT 1;`
    const stripped = stripSqlComments(sql)
    expect(stripped).toContain('CREATE OR REPLACE VIEW v_x')
    const [r] = analyzeMigrationSql(sql)
    expect(r).toMatchObject({ viewName: 'v_x', ok: true })
  })

  it('a real line comment is still stripped', () => {
    expect(stripSqlComments('SELECT 1; -- trailing note\nSELECT 2;')).not.toContain('trailing note')
  })

  it('a real block comment is still stripped, non-nested', () => {
    expect(stripSqlComments('SELECT /* noise */ 1;')).not.toContain('noise')
  })

  it('does not treat -- inside a double-quoted identifier as a comment start', () => {
    const sql = `CREATE OR REPLACE VIEW "v--x" WITH (security_invoker = true) AS SELECT 1;`
    const [r] = analyzeMigrationSql(sql)
    expect(r.ok).toBe(true)
  })

  it('honours dollar-quote delimiters — a statement after one is still scanned', () => {
    // The delimiters bound the region; the BODY is stripped recursively (it is
    // plpgsql/SQL source, so its own comments are real comments). What must
    // never happen is the region swallowing the statement that follows it.
    const sql = `SELECT $tag$ -- inner comment /* and this */ $tag$; CREATE OR REPLACE VIEW v_x WITH (security_invoker = true) AS SELECT 1;`
    const stripped = stripSqlComments(sql)
    expect(stripped).toContain('CREATE OR REPLACE VIEW v_x')
    expect(analyzeMigrationSql(sql)).toEqual([{ viewName: 'v_x', ok: true, reason: '' }])
  })
})

describe('extractOptionsRegion — the AS-search bound', () => {
  it('normal case: options are everything before the body-opening AS', () => {
    const region = extractOptionsRegion(' WITH (security_invoker = true) AS SELECT 1;')
    expect(region).toBe(' WITH (security_invoker = true) ')
  })

  it('malformed input with no AS at all does not bleed into a later statement', () => {
    // Regression: with no bound, a CREATE VIEW missing `AS` entirely read the
    // NEXT statement's `security_invoker` option as its own. Such SQL could
    // never actually apply (Postgres requires AS), but the matcher must not
    // silently launder it into a pass.
    const rest = ' SELECT 1;\nCREATE OR REPLACE VIEW v_good WITH (security_invoker = true) AS SELECT 1;'
    const region = extractOptionsRegion(rest)
    expect(region).not.toContain('security_invoker')
  })

  it('the bound is a no-op for every well-formed statement (AS always precedes any ;)', () => {
    const rest = ' WITH (security_invoker = true) AS SELECT a, b FROM t WHERE x = 1;'
    expect(extractOptionsRegion(rest)).toBe(' WITH (security_invoker = true) ')
  })
})

describe("alterSetsInvoker — [^)]* must not falsely reject a realistic SET list", () => {
  it('security_barrier before security_invoker in the same parens still matches', () => {
    expect(
      alterSetsInvoker('ALTER VIEW v_x SET (security_barrier = true, security_invoker = true);', 'v_x'),
    ).toBe(true)
  })

  it('a quoted-string option value before security_invoker still matches', () => {
    expect(
      alterSetsInvoker("ALTER VIEW v_x SET (check_option = 'local', security_invoker=true);", 'v_x'),
    ).toBe(true)
  })
})

describe('multiple CREATE VIEWs in one file are judged independently', () => {
  it('a good one and a bad one in the same file both report correctly', () => {
    const sql = `
      CREATE OR REPLACE VIEW v_good WITH (security_invoker = true) AS SELECT 1;
      CREATE OR REPLACE VIEW v_bad AS SELECT 1;
    `
    const results = analyzeMigrationSql(sql)
    expect(results).toHaveLength(2)
    expect(results.find((r) => r.viewName === 'v_good')?.ok).toBe(true)
    expect(results.find((r) => r.viewName === 'v_bad')?.ok).toBe(false)
  })

  it('three views, three independent verdicts, in file order', () => {
    const sql = `
      CREATE VIEW v1 WITH (security_invoker = true) AS SELECT 1;
      CREATE VIEW v2 AS SELECT 1;
      CREATE VIEW v3 WITH (security_invoker = true) AS SELECT 1;
    `
    const results = analyzeMigrationSql(sql)
    expect(results.map((r) => [r.viewName, r.ok])).toEqual([
      ['v1', true],
      ['v2', false],
      ['v3', true],
    ])
  })
})

// ---------------------------------------------------------------------------
// QUOTED SCHEMA on the ALTER side — `ALTER VIEW "public"."v_x" SET (…)`.
//
// Measured 2026-09-07 as a CONTROL/ABSENT/EXOTIC triple against the real guard.
// `findCreateViews` reads a quoted-schema name fine (its character class
// includes `"` and `.`), and an inline `WITH (security_invoker = true)` on such
// a CREATE is honoured — so this is the guard's one fail-LOUD-only shape: the
// view is judged, it is just judged as unfixed. The ALTER pattern's schema
// alternative was `(?:[a-z0-9_]+\.)?`, unquoted-only, so the house pattern
// (`CREATE` then a same-file `ALTER … SET (security_invoker = true)`) spelled
// the way pg_dump and the Supabase SQL editor spell it reads as no ALTER at
// all, and a correctly-fixed view is reported as an RLS bypass.
describe('quoted-schema ALTER VIEW', () => {
  it('CONTROL — the unquoted ALTER satisfies the CREATE, and no ALTER does not', () => {
    const fixed = `
      CREATE OR REPLACE VIEW public.v_x AS SELECT 1;
      ALTER VIEW public.v_x SET (security_invoker = true);
    `
    expect(analyzeMigrationSql(fixed)[0].ok).toBe(true)
    expect(analyzeMigrationSql(`CREATE OR REPLACE VIEW public.v_x AS SELECT 1;`)[0].ok).toBe(false)
  })

  it('accepts a quoted schema on the ALTER', () => {
    expect(alterSetsInvoker('ALTER VIEW "public"."v_x" SET (security_invoker = true);', 'v_x')).toBe(true)
  })

  it('accepts a quoted schema on both the CREATE and the ALTER', () => {
    const sql = `
      CREATE OR REPLACE VIEW "public"."v_x" AS SELECT 1;
      ALTER VIEW "public"."v_x" SET (security_invoker = true);
    `
    expect(analyzeMigrationSql(sql)[0].ok).toBe(true)
  })

  it('accepts IF EXISTS alongside a quoted schema', () => {
    expect(alterSetsInvoker('ALTER VIEW IF EXISTS "public"."v_x" SET (security_invoker = true);', 'v_x')).toBe(true)
  })

  // NEGATIVE — widening the schema alternative must not let a DIFFERENT view's
  // ALTER satisfy this one. The bare tail is what identifies the view.
  it('still refuses another view’s quoted-schema ALTER', () => {
    expect(alterSetsInvoker('ALTER VIEW "public"."v_other" SET (security_invoker = true);', 'v_x')).toBe(false)
  })

  // NEGATIVE — a quoted-schema ALTER that sets something else is still not a fix.
  it('still refuses a quoted-schema ALTER that does not set security_invoker', () => {
    expect(alterSetsInvoker('ALTER VIEW "public"."v_x" SET (security_barrier = true);', 'v_x')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// THE VALUE FAMILY (PR 4 T21) — the guard used to ask "does the text MENTION
// security_invoker?", so `WITH (security_invoker = false)` and
// `ALTER VIEW v SET (security_invoker = false)` both passed as a fix. It now
// asks for a TRUE value, read from the option list itself. One row per
// spelling, each driven four ways:
//
//   CREATE  — the options on the CREATE VIEW's own WITH (...)
//   ALTER   — a plain CREATE followed by ALTER VIEW … SET (<options>)
//   VALUE   — `securityInvokerValue` on the bare list (true | false | null)
//   CONTROL — the ordinary `= true` spelling in the same call shape IS seen,
//             so a NEGATIVE row going red proves the guard READ the value
//             rather than being blind to the statement.
//
// Every NEGATIVE row below passed under the old mention-only OR.
// ---------------------------------------------------------------------------
const createWith = (opts: string, name = 'v_x') =>
  `CREATE OR REPLACE VIEW ${name} WITH (${opts}) AS SELECT 1;`
const createPlain = (name = 'v_x') => `CREATE OR REPLACE VIEW ${name} AS SELECT 1;`
const alterSet = (opts: string, name = 'v_x') => `ALTER VIEW ${name} SET (${opts});`
const alterReset = (name = 'v_x') => `ALTER VIEW ${name} RESET (security_invoker);`

/** Spellings Postgres's `parse_bool` reads as TRUE (and the bare option). */
const TRUE_SPELLINGS: { name: string; opts: string }[] = [
  { name: '= true', opts: 'security_invoker = true' },
  { name: '= TRUE', opts: 'security_invoker = TRUE' },
  { name: '= on', opts: 'security_invoker = on' },
  { name: '= 1', opts: 'security_invoker = 1' },
  { name: "= 'true'", opts: "security_invoker = 'true'" },
  { name: '= "on" (double-quoted)', opts: 'security_invoker = "on"' },
  { name: '= t', opts: 'security_invoker = t' },
  { name: '= y', opts: 'security_invoker = y' },
  { name: '= yes', opts: 'security_invoker = yes' },
  { name: "= 'ON' (quoted, upper case)", opts: "security_invoker = 'ON'" },
  { name: '= tru (parse_bool accepts a prefix)', opts: 'security_invoker = tru' },
  { name: 'no spaces around =', opts: 'security_invoker=true' },
  { name: 'upper-case option name', opts: 'SECURITY_INVOKER = TRUE' },
  { name: 'quoted option name', opts: '"security_invoker" = true' },
  { name: 'bare option (means true in Postgres)', opts: 'security_invoker' },
  {
    name: 'security_barrier = true, security_invoker = true',
    opts: 'security_barrier = true, security_invoker = true',
  },
  {
    name: 'a ")" inside an earlier quoted value does not end the list',
    opts: "check_option = 'a)b', security_invoker = true",
  },
]

/** Spellings that are NOT true: false values, unknown values, an empty value. */
const NOT_TRUE_SPELLINGS: { name: string; opts: string }[] = [
  { name: '= false', opts: 'security_invoker = false' },
  { name: '= FALSE', opts: 'security_invoker = FALSE' },
  { name: '= off', opts: 'security_invoker = off' },
  { name: '= 0', opts: 'security_invoker = 0' },
  { name: "= 'false'", opts: "security_invoker = 'false'" },
  { name: '= f', opts: 'security_invoker = f' },
  { name: '= n', opts: 'security_invoker = n' },
  { name: '= no', opts: 'security_invoker = no' },
  { name: '= 2 (unknown value)', opts: 'security_invoker = 2' },
  { name: "= 'maybe' (unknown value)", opts: "security_invoker = 'maybe'" },
  { name: '= truthy (a longer word, not a prefix of true)', opts: 'security_invoker = truthy' },
  { name: '= (empty value)', opts: 'security_invoker =' },
  {
    name: 'security_barrier = true, security_invoker = false',
    opts: 'security_barrier = true, security_invoker = false',
  },
  {
    name: 'security_invoker = false in the FIRST slot, security_barrier after',
    opts: 'security_invoker = false, security_barrier = true',
  },
]

describe('the value family — only a TRUE security_invoker value is a fix', () => {
  it('CONTROL: the ordinary `= true` spelling is a fix via CREATE WITH, via ALTER SET, and by value', () => {
    expect(analyzeMigrationSql(createWith('security_invoker = true'))[0].ok).toBe(true)
    expect(analyzeMigrationSql(`${createPlain()}\n${alterSet('security_invoker = true')}`)[0].ok).toBe(true)
    expect(securityInvokerValue('security_invoker = true')).toBe(true)
    // …and the bare view is still unfixed in the same call shape.
    expect(analyzeMigrationSql(createPlain())[0].ok).toBe(false)
  })

  describe.each(TRUE_SPELLINGS)('POSITIVE: $name', ({ opts }) => {
    it('CREATE WITH (…) is a fix', () => {
      expect(analyzeMigrationSql(createWith(opts))[0].ok).toBe(true)
    })
    it('a later ALTER … SET (…) is a fix', () => {
      expect(analyzeMigrationSql(`${createPlain()}\n${alterSet(opts)}`)[0].ok).toBe(true)
      expect(alterSetsInvoker(alterSet(opts), 'v_x')).toBe(true)
    })
    it('securityInvokerValue reads true', () => {
      expect(securityInvokerValue(opts)).toBe(true)
    })
  })

  describe.each(NOT_TRUE_SPELLINGS)('NEGATIVE: $name', ({ opts }) => {
    it('CREATE WITH (…) is NOT a fix', () => {
      expect(analyzeMigrationSql(createWith(opts))[0].ok).toBe(false)
    })
    it('a later ALTER … SET (…) is NOT a fix', () => {
      expect(analyzeMigrationSql(`${createPlain()}\n${alterSet(opts)}`)[0].ok).toBe(false)
      expect(alterSetsInvoker(alterSet(opts), 'v_x')).toBe(false)
    })
    it('securityInvokerValue reads false', () => {
      expect(securityInvokerValue(opts)).toBe(false)
    })
  })

  it('an option list that does not mention security_invoker is unfixed (not a false value)', () => {
    // Not a NEGATIVE row: the old mention-only rule rejected this one too.
    expect(analyzeMigrationSql(createWith('security_barrier = true'))[0].ok).toBe(false)
    expect(analyzeMigrationSql(`${createPlain()}\n${alterSet('security_barrier = true')}`)[0].ok).toBe(false)
  })

  it('securityInvokerValue: nothing to read is null, and the LAST mention in a list decides', () => {
    expect(securityInvokerValue('')).toBeNull()
    expect(securityInvokerValue('security_barrier = true')).toBeNull()
    expect(securityInvokerValue('security_invoker = false, security_invoker = true')).toBe(true)
    expect(securityInvokerValue('security_invoker = true, security_invoker = false')).toBe(false)
  })
})

// Final STATEMENT ORDER per view (Rev 2.4). `stmts` are joined in file order;
// `expect` is the verdict of each CREATE VIEW, in file order. `control` is the
// same shape with the downgrade turned into a `true` (default: false/RESET →
// true) — it must PASS, which is what proves a NEGATIVE row went red because
// the guard read the downgrade and not because it cannot see the statements.
type OrderRow = { name: string; stmts: string[]; expect: boolean[]; control?: string[] }

const toTrue = (s: string) =>
  s
    .replace(/security_invoker = false/g, 'security_invoker = true')
    .replace(/RESET \(security_invoker\)/g, 'SET (security_invoker = true)')

const NEGATIVE_ORDER: OrderRow[] = [
  {
    name: 'CREATE true, then ALTER SET false (the Rev 2.4 downgrade)',
    stmts: [createWith('security_invoker = true'), alterSet('security_invoker = false')],
    expect: [false],
  },
  {
    name: 'CREATE true, then ALTER RESET (RESET restores the default, false)',
    stmts: [createWith('security_invoker = true'), alterReset()],
    expect: [false],
  },
  {
    name: 'ALTER SET true BEFORE a CREATE WITH false (the CREATE comes last)',
    stmts: [alterSet('security_invoker = true'), createWith('security_invoker = false')],
    expect: [false],
    control: [alterSet('security_invoker = true'), createWith('security_invoker = true')],
  },
  {
    name: 'plain CREATE, ALTER true, then ALTER false',
    stmts: [createPlain(), alterSet('security_invoker = true'), alterSet('security_invoker = false')],
    expect: [false],
  },
  {
    name: 'plain CREATE, SET (security_invoker = true), then RESET',
    stmts: [createPlain(), alterSet('security_invoker = true'), alterReset()],
    expect: [false],
  },
  {
    name: 'CREATE true, ALTER true, then ALTER false',
    stmts: [
      createWith('security_invoker = true'),
      alterSet('security_invoker = true'),
      alterSet('security_invoker = false'),
    ],
    expect: [false],
  },
  {
    name: 'ALTER true BEFORE the CREATE, ALTER false AFTER it',
    stmts: [alterSet('security_invoker = true'), createPlain(), alterSet('security_invoker = false')],
    expect: [false],
  },
  {
    name: 'schema-qualified, quoted, IF EXISTS ALTER false after a CREATE true',
    stmts: [
      createWith('security_invoker = true', 'public.v_x'),
      'ALTER VIEW IF EXISTS "public"."v_x" SET (security_invoker = false);',
    ],
    expect: [false],
  },
  {
    name: 'the downgrade sits in a multi-option SET list',
    stmts: [
      createWith('security_invoker = true'),
      alterSet('security_barrier = true, security_invoker = false'),
    ],
    expect: [false],
  },
  {
    name: 'a CREATE true, ALTER false, then a SECOND plain CREATE of the same view (a replace resets)',
    stmts: [
      createWith('security_invoker = true'),
      alterSet('security_invoker = false'),
      createPlain(),
    ],
    expect: [false, false],
    control: [createWith('security_invoker = true'), alterSet('security_invoker = true'), createPlain()],
  },
  {
    name: 'WINDOW: an ALTER true before CREATE #1 does not reach CREATE #2 of the same view',
    stmts: [alterSet('security_invoker = true'), createPlain(), createPlain()],
    expect: [true, false],
    control: [alterSet('security_invoker = true'), createPlain(), createWith('security_invoker = true')],
  },
  {
    name: 'WINDOW: an ALTER false after CREATE #2 does not downgrade CREATE #1',
    stmts: [createWith('security_invoker = true'), createWith('security_invoker = true'), alterSet('security_invoker = false')],
    expect: [true, false],
  },
]

const POSITIVE_ORDER: OrderRow[] = [
  {
    name: 'plain CREATE, then ALTER SET true',
    stmts: [createPlain(), alterSet('security_invoker = true')],
    expect: [true],
  },
  {
    name: 'CREATE false, then ALTER SET true (the reverse of the downgrade)',
    stmts: [createWith('security_invoker = false'), alterSet('security_invoker = true')],
    expect: [true],
  },
  {
    name: 'CREATE true, ALTER false, ALTER true (the last mention wins)',
    stmts: [createWith('security_invoker = true'), alterSet('security_invoker = false'), alterSet('security_invoker = true')],
    expect: [true],
  },
  {
    name: 'CREATE true, RESET, then SET true',
    stmts: [createWith('security_invoker = true'), alterReset(), alterSet('security_invoker = true')],
    expect: [true],
  },
  {
    name: 'ALTER false, ALTER true, then a plain CREATE (false then true passes)',
    stmts: [alterSet('security_invoker = false'), alterSet('security_invoker = true'), createPlain()],
    expect: [true],
  },
  {
    name: 'HOUSE PATTERN (20260601130000): ALTER SET true BEFORE a plain CREATE OR REPLACE',
    stmts: [alterSet('security_invoker = true'), createPlain()],
    expect: [true],
  },
  {
    name: 'an ALTER that does not mention security_invoker leaves the CREATE true standing',
    stmts: [createWith('security_invoker = true'), alterSet('security_barrier = true')],
    expect: [true],
  },
  {
    name: 'an ALTER false on a DIFFERENT view does not downgrade this one',
    stmts: [createWith('security_invoker = true'), alterSet('security_invoker = false', 'v_other')],
    expect: [true],
  },
  {
    name: 'a RESET on a DIFFERENT view does not downgrade this one',
    stmts: [createWith('security_invoker = true'), alterReset('v_other')],
    expect: [true],
  },
  {
    name: 'each of two CREATEs of one view is judged in its own window',
    stmts: [
      createWith('security_invoker = true'),
      alterSet('security_invoker = false'),
      createWith('security_invoker = true'),
    ],
    expect: [false, true],
  },
]

describe('final statement order per view — the last security_invoker mention decides', () => {
  const sqlOf = (stmts: string[]) => stmts.join('\n')
  const verdicts = (stmts: string[]) => analyzeMigrationSql(sqlOf(stmts)).map((r) => r.ok)

  it.each(NEGATIVE_ORDER)('NEGATIVE: $name', ({ stmts, expect: want }) => {
    expect(verdicts(stmts)).toEqual(want)
    expect(want).toContain(false)
  })

  it.each(NEGATIVE_ORDER)('CONTROL: $name — with the downgrade turned into `true`, it passes', ({ stmts, control }) => {
    const ctl = control ?? stmts.map(toTrue)
    expect(verdicts(ctl).every(Boolean)).toBe(true)
  })

  it.each(POSITIVE_ORDER)('POSITIVE: $name', ({ stmts, expect: want }) => {
    expect(verdicts(stmts)).toEqual(want)
  })

  it.each(NEGATIVE_ORDER)('TRAILING: $name — a real unfixed view after it is still caught', ({ stmts }) => {
    const results = analyzeMigrationSql(`${sqlOf(stmts)}\n${REAL_BAD}`)
    expect(results.at(-1)).toMatchObject({ viewName: 'v_real', ok: false })
  })

  it('TRAILING: a real unfixed view after a `= false` ALTER is caught, and the ALTER does not rescue it', () => {
    const sql = `${createPlain('v_a')}\n${alterSet('security_invoker = false', 'v_a')}\n${REAL_BAD}`
    expect(analyzeMigrationSql(sql).map((r) => [r.viewName, r.ok])).toEqual([
      ['v_a', false],
      ['v_real', false],
    ])
  })

  it('a SET true on one view and a downgrade on another are judged independently', () => {
    const sql = [
      createWith('security_invoker = true', 'v_a'),
      createWith('security_invoker = true', 'v_b'),
      alterSet('security_invoker = false', 'v_b'),
    ].join('\n')
    expect(analyzeMigrationSql(sql).map((r) => [r.viewName, r.ok])).toEqual([
      ['v_a', true],
      ['v_b', false],
    ])
  })
})

// ---------------------------------------------------------------------------
// THE STRIPPER FAMILY — three bugs of one shape have now shipped in
// `stripSqlComments`, so this table exists to make the FOURTH fail loudly
// instead of silently. Every way SQL can hide text from the scanner (or look
// like it hides it and not) gets one row, driven three ways:
//
//   control  — the DDL in its ORDINARY spelling. Without this arm, "the hidden
//              fixture produced nothing" is indistinguishable from a matcher
//              that is blind to the shape entirely — the exact false-clean
//              this whole module was split out to prevent.
//   hidden   — the SAME DDL text, inert (commented out, or prose inside a
//              comment). Must produce ZERO findings. This is the false-RED
//              direction: PR #1073's `lint:invoker` failure was a migration
//              with no view DDL in it at all.
//   trailing — the hidden fixture followed by a REAL, unfixed view. Exactly
//              ONE finding, and it must be the real one. This is the
//              false-GREEN direction: a stripper that blanks too much (the
//              1st header bug) or resurrects too much (the 2nd) fails here.
//
// Adding a shape: add a row. Do not patch a shape in place without one.
// ---------------------------------------------------------------------------

/** The inert-DDL text every `hidden` fixture below wraps in a different way. */
const PROSE = 'a CREATE OR REPLACE VIEW drops the option silently'

/** A real, unfixed view. Every `trailing` fixture must still find exactly this. */
const REAL_BAD = 'CREATE OR REPLACE VIEW v_real AS SELECT 1;'

const HIDDEN_FAMILY: { name: string; control: string; hidden: string }[] = [
  {
    name: 'a top-level line comment',
    control: `CREATE OR REPLACE VIEW v_c AS SELECT 1;`,
    hidden: `-- ${PROSE}\n`,
  },
  {
    name: 'a top-level block comment',
    control: `CREATE OR REPLACE VIEW v_c AS SELECT 1;`,
    hidden: `/* ${PROSE} */\n`,
  },
  {
    name: 'a NESTED block comment (the 2nd header bug: closing on the first */)',
    control: `CREATE OR REPLACE VIEW v_c AS SELECT 1;`,
    hidden: `/* outer /* inner */ ${PROSE} */\n`,
  },
  {
    name: 'a line comment inside an anonymous $$ … $$ body',
    control: `CREATE OR REPLACE VIEW v_c AS SELECT 1;`,
    hidden: `DO $$\nBEGIN\n  -- ${PROSE}\n  RAISE NOTICE 'x';\nEND\n$$;\n`,
  },
  {
    name: 'a line comment inside a TAGGED $verify$ … $verify$ body (PR #1073)',
    control: `CREATE OR REPLACE VIEW v_c AS SELECT 1;`,
    hidden: `DO $verify$\nBEGIN\n  -- ${PROSE}\n  RAISE NOTICE 'x';\nEND\n$verify$;\n`,
  },
  {
    name: 'a block comment inside a dollar-quoted body',
    control: `CREATE OR REPLACE VIEW v_c AS SELECT 1;`,
    hidden: `DO $$\nBEGIN\n  /* ${PROSE} */\n  RAISE NOTICE 'x';\nEND\n$$;\n`,
  },
  {
    name: 'a line comment in an OUTER body, after a NESTED dollar-quote closes',
    control: `CREATE OR REPLACE VIEW v_c AS SELECT 1;`,
    hidden:
      `CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $outer$\n` +
      `BEGIN\n  EXECUTE $inner$ SELECT 1 $inner$;\n  -- ${PROSE}\nEND\n$outer$;\n`,
  },
  {
    name: 'a line comment inside a $_$-tagged body (underscore tag)',
    control: `CREATE OR REPLACE VIEW v_c AS SELECT 1;`,
    hidden: `DO $_$\nBEGIN\n  -- ${PROSE}\nEND\n$_$;\n`,
  },
]

describe('the stripper family — inert DDL text must never be scanned as DDL', () => {
  it.each(HIDDEN_FAMILY)('CONTROL: $name — the ordinary spelling IS seen', ({ control }) => {
    // If this ever goes to zero the shape below proves nothing.
    expect(analyzeMigrationSql(control)).toHaveLength(1)
  })

  it.each(HIDDEN_FAMILY)('HIDDEN: $name — produces no finding', ({ hidden }) => {
    expect(analyzeMigrationSql(hidden)).toEqual([])
  })

  it.each(HIDDEN_FAMILY)('TRAILING: $name — a real view after it is still caught', ({ hidden }) => {
    const results = analyzeMigrationSql(`${hidden}\n${REAL_BAD}`)
    expect(results.map((r) => [r.viewName, r.ok])).toEqual([['v_real', false]])
  })

  it('TRAILING also holds with the real view BEFORE the hidden text', () => {
    for (const { hidden } of HIDDEN_FAMILY) {
      const results = analyzeMigrationSql(`${REAL_BAD}\n${hidden}`)
      expect(results.map((r) => r.viewName)).toEqual(['v_real'])
    }
  })
})

// ---------------------------------------------------------------------------
// The MIRROR of the table above: a comment MARKER that is not a comment. Each
// of these used to (or could) blank live SQL, which is the silent direction —
// the view never enters the scan and a missing `security_invoker` ships.
// ---------------------------------------------------------------------------
const NOT_A_COMMENT_FAMILY: { name: string; sql: string; expect: [string, boolean][] }[] = [
  {
    name: '-- inside a single-quoted string literal (the 1st header bug)',
    sql: `CREATE TABLE t (note text DEFAULT 'foo -- bar'); ${REAL_BAD}`,
    expect: [['v_real', false]],
  },
  {
    name: '/* inside a single-quoted string literal',
    sql: `CREATE TABLE t (note text DEFAULT 'foo /* bar'); ${REAL_BAD}`,
    expect: [['v_real', false]],
  },
  {
    name: '-- inside a double-quoted identifier',
    sql: `CREATE TABLE "t -- x" (a int); ${REAL_BAD}`,
    expect: [['v_real', false]],
  },
  {
    name: '-- inside a string literal INSIDE a dollar-quoted body',
    sql: `DO $$\nBEGIN\n  RAISE NOTICE 'not -- a comment';\n  ${REAL_BAD}\nEND\n$$;`,
    expect: [['v_real', false]],
  },
  {
    name: 'live DDL in a plpgsql body is judged, not skipped',
    sql: `DO $$\nBEGIN\n  ${REAL_BAD}\nEND\n$$;`,
    expect: [['v_real', false]],
  },
  {
    name: 'live DDL inside an EXECUTE literal in a body is judged too',
    sql: `DO $$\nBEGIN\n  EXECUTE 'CREATE OR REPLACE VIEW v_real AS SELECT 1';\nEND\n$$;`,
    expect: [['v_real', false]],
  },
  {
    name: 'a fixed view inside a body still passes (the recursion is not a blanket fail)',
    sql: `DO $$\nBEGIN\n  CREATE OR REPLACE VIEW v_real WITH (security_invoker = true) AS SELECT 1;\nEND\n$$;`,
    expect: [['v_real', true]],
  },
  {
    name: '$1 / $2 positional params are not dollar-quote delimiters',
    sql: `SELECT $1, $2 FROM t; ${REAL_BAD}`,
    expect: [['v_real', false]],
  },
  {
    name: 'an UNTERMINATED dollar quote does not swallow the rest of the file',
    sql: `DO $$ BEGIN RAISE NOTICE 'oops';\n${REAL_BAD}`,
    expect: [['v_real', false]],
  },
]

describe('the stripper family — a comment MARKER that is not a comment must not blank live SQL', () => {
  it.each(NOT_A_COMMENT_FAMILY)('$name', ({ sql, expect: want }) => {
    expect(analyzeMigrationSql(sql).map((r) => [r.viewName, r.ok])).toEqual(want)
  })
})

// The exact shape that failed PR #1073's `Static guards` check: migration
// 20260908010000 contains no view DDL at all, but the guard reported
// `CREATE VIEW drops` off a `--` comment inside its `DO $verify$` block.
describe('regression — migration 20260908010000 (PR #1073)', () => {
  const sql = `
BEGIN;
REVOKE ALL ON TABLE public.employees FROM anon;
DO $verify$
DECLARE v text;
BEGIN
  -- security_invoker is the reason this migration is tidiness rather than a
  -- fix for a live leak, so it is asserted rather than trusted. A
  -- CREATE OR REPLACE VIEW drops the option silently; if one of these has
  -- already lost it, the finding is bigger than the grant.
  RAISE NOTICE 'ok';
END
$verify$;
COMMIT;
`
  it('produces no finding — the file contains no CREATE VIEW', () => {
    expect(analyzeMigrationSql(sql)).toEqual([])
  })

  it('CONTROL — the same file WITH a real unfixed view is still caught', () => {
    expect(analyzeMigrationSql(sql.replace('COMMIT;', () => `${REAL_BAD}\nCOMMIT;`))).toEqual([
      { viewName: 'v_real', ok: false, reason: expect.stringContaining('v_real') },
    ])
  })
})
