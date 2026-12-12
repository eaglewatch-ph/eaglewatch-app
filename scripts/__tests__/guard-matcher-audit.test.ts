// Unit tests for the matcher fixes in the 2026-09-07 guard audit — the pass
// that measured `lint:definer-grants`, `lint:table-grants` and `lint:tap`
// (the three `scripts/check-*.mjs` the #1041/#1067 marker-blindness audit never
// reached: two of them shipped the same day #1067 merged).
//
// 45 shapes were measured as CONTROL / ABSENT / EXOTIC triples against the REAL
// `npm run lint:*` run end-to-end: 12 read a real offence as clean (SILENT) and
// 18 read a correct, legitimate spelling as broken (LOUD). 15 honest negatives
// proved the harness discriminates. Every assertion below pins one of those
// measurements.
//
// 🚨 EVERY mechanism is pinned in BOTH directions. The recurring way this family
// of guards breaks is a fix that carries the same defect one level down — five
// times on record — so each block asserts what the matcher must now SEE and,
// immediately after, what it must still REFUSE. Deleting either half is how the
// next "simplification" reopens the hole.

import { describe, it, expect } from 'vitest'
import {
  analyzeMigrationSql as analyzeDefiner,
  findCreatedFunctions,
  findAlterDefinerFunctions,
  hasExplicitRevoke,
  grantRevokeEvents,
  blankQuotedBodies,
  optOuts as definerOptOuts,
} from '../lib/definer-grant-matchers.mjs'
import {
  analyzeMigrationSql as analyzeTable,
  findCreatedTables,
  hasGrant,
  hasSequenceGrant,
  hasSerialColumn,
  optOuts as tableOptOuts,
} from '../lib/table-grant-matchers.mjs'
import { stripSqlComments } from '../lib/view-invoker-matchers.mjs'
import {
  HAS_LITERAL_44,
  HAS_HEIGHT_44,
  MIN_HEIGHT_TAP,
  INLINE_INEFFECTIVE_SIZE,
  IS_DISPLAY_NONE,
  isPropagationOnly,
  expandTag,
  localClassConsts,
} from '../lib/tap-target-matchers.mjs'

const definerFn = (name: string, extra = '') =>
  `CREATE OR REPLACE FUNCTION public.${name}(p uuid)\n` +
  `RETURNS integer LANGUAGE sql SECURITY DEFINER AS 'select 1';\n${extra}`
const unlocked = (sql: string, name: string) =>
  analyzeDefiner(sql).some((r) => r.fnName === name && !r.ok)

// ---------------------------------------------------------------------------
describe('definer guard — the four silent shapes', () => {
  it('sees SECURITY DEFINER attached out of band by ALTER FUNCTION', () => {
    const sql =
      `CREATE OR REPLACE FUNCTION public.f(p uuid) RETURNS integer LANGUAGE sql AS 'select 1';\n` +
      `ALTER FUNCTION public.f(uuid) SECURITY DEFINER;\n`
    expect(findAlterDefinerFunctions(sql)).toContain('f')
    expect(unlocked(sql, 'f')).toBe(true)
    // …and an ALTER that does something ELSE must not make a function definer.
    const pinned =
      `CREATE OR REPLACE FUNCTION public.g(p uuid) RETURNS integer LANGUAGE sql AS 'select 1';\n` +
      `ALTER FUNCTION public.g(uuid) SET search_path = public;\n`
    expect(findAlterDefinerFunctions(pinned).size).toBe(0)
    expect(unlocked(pinned, 'g')).toBe(false)
  })

  it('returns EVERY function a statement creates, not just the first', () => {
    const doBlock =
      `DO $do$\nBEGIN\n` +
      `  EXECUTE $f$ CREATE FUNCTION public.a() RETURNS int SECURITY DEFINER AS 'select 1' $f$;\n` +
      `  EXECUTE $g$ CREATE FUNCTION public.b() RETURNS int SECURITY DEFINER AS 'select 2' $g$;\n` +
      `END\n$do$;\n`
    expect(findCreatedFunctions(doBlock).map((f) => f.name)).toEqual(['a', 'b'])
    expect(unlocked(doBlock, 'b')).toBe(true)
  })

  it('judges each function in a statement on ITS OWN slice', () => {
    // The second function is plainly invoker; the first one's SECURITY DEFINER
    // must not be attributed to it.
    const two =
      `DO $do$ BEGIN\n` +
      `  EXECUTE $f$ CREATE FUNCTION public.a() RETURNS int SECURITY DEFINER AS 'select 1' $f$;\n` +
      `  EXECUTE $g$ CREATE FUNCTION public.b() RETURNS int AS 'select 2' $g$;\n` +
      `END $do$;\n`
    const found = findCreatedFunctions(two)
    expect(found.find((f) => f.name === 'a')?.isDefiner).toBe(true)
    expect(found.find((f) => f.name === 'b')?.isDefiner).toBe(false)
  })

  it('does not let "returns trigger" inside a BODY exempt a non-trigger function', () => {
    const sql =
      `CREATE OR REPLACE FUNCTION public.f() RETURNS integer LANGUAGE plpgsql SECURITY DEFINER AS $$\n` +
      `BEGIN\n` +
      `  EXECUTE 'CREATE FUNCTION h() RETURNS trigger AS $t$ BEGIN RETURN NEW; END $t$';\n` +
      `  RETURN 1;\nEND\n$$;\n`
    expect(findCreatedFunctions(sql)[0].isTrigger).toBe(false)
    expect(unlocked(sql, 'f')).toBe(true)
    // 🚨 A REAL trigger function must still be exempt — the exemption is
    // verified (Postgres refuses a direct call regardless of privilege), not a
    // convenience, and removing it would fire on nearly every trigger migration.
    const real =
      `CREATE OR REPLACE FUNCTION public.t() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$\n` +
      `BEGIN RETURN NEW; END $$;\n`
    expect(findCreatedFunctions(real)[0].isTrigger).toBe(true)
    expect(analyzeDefiner(real)).toEqual([])
  })

  it('🚨 does not let "returns trigger" in body PROSE exempt a function', () => {
    // The case per-function SLICING cannot reach — no nested CREATE to slice
    // at, so only blanking the body separates this from a real signature. And
    // a comment inside a dollar-quoted body is NOT removed by stripSqlComments
    // (the body is a string literal), so this text really does survive to the
    // matcher. Added because the positive control proved the slicing alone was
    // carrying the earlier nested-CREATE test.
    const sql =
      `CREATE OR REPLACE FUNCTION public.f() RETURNS integer LANGUAGE plpgsql SECURITY DEFINER AS $$\n` +
      `BEGIN\n` +
      `  -- never call this from a RETURNS trigger context\n` +
      `  RETURN 1;\nEND $$;\n`
    expect(findCreatedFunctions(sql)[0].isTrigger).toBe(false)
    expect(unlocked(sql, 'f')).toBe(true)
  })

  it('keeps SECURITY DEFINER visible when it sits AFTER the body', () => {
    // Blanking the body must not truncate the signature — this is the common
    // spelling and losing it would be silent.
    const sql =
      `CREATE OR REPLACE FUNCTION public.f() RETURNS int AS $$ SELECT 1 $$\n` +
      `LANGUAGE sql SECURITY DEFINER;\n`
    expect(findCreatedFunctions(sql)[0].isDefiner).toBe(true)
  })

  it('does not let a revoke of a DIFFERENT function bleed across statements', () => {
    const sql =
      definerFn('f') +
      `REVOKE EXECUTE ON FUNCTION public.other_a(uuid) FROM PUBLIC;\n` +
      `GRANT EXECUTE ON FUNCTION public.f(uuid) TO service_role;\n` +
      `REVOKE EXECUTE ON FUNCTION public.other_b(uuid) FROM PUBLIC, anon;\n`
    expect(hasExplicitRevoke(stripSqlComments(sql), 'f')).toBe(false)
    expect(unlocked(sql, 'f')).toBe(true)
    // …while a real revoke of f, in the same crowded file, still counts.
    const good = sql + `REVOKE EXECUTE ON FUNCTION public.f(uuid) FROM PUBLIC, anon;\n`
    expect(hasExplicitRevoke(stripSqlComments(good), 'f')).toBe(true)
  })
})

describe('definer guard — REVOKE ALL, the repo house style', () => {
  it('reads REVOKE ALL ON FUNCTION as a revoke of EXECUTE', () => {
    // 96 occurrences in this repo against 182 REVOKE EXECUTE. ALL on a function
    // IS execute — it is the only privilege a function has.
    const sql = definerFn('f', `REVOKE ALL ON FUNCTION public.f(uuid) FROM PUBLIC, anon, authenticated;\n`)
    expect(unlocked(sql, 'f')).toBe(false)
    expect(grantRevokeEvents(stripSqlComments(sql))).toContainEqual({
      action: 'revoke', fnName: 'f', role: 'anon',
    })
  })

  it('still refuses a revoke that names no privilege this guard cares about', () => {
    const sql = definerFn('f', `REVOKE TRIGGER ON TABLE public.f FROM anon;\n`)
    expect(unlocked(sql, 'f')).toBe(true)
  })

  it('records a GRANT ALL back to a client role as OPEN, not closed', () => {
    // The drift check is one bit per (function, ROLE); collapsing grant and
    // revoke would report every deliberately-authenticated RPC as drift forever.
    const sql = `GRANT ALL ON FUNCTION public.f(uuid) TO authenticated;\n`
    expect(grantRevokeEvents(sql)).toContainEqual({
      action: 'grant', fnName: 'f', role: 'authenticated',
    })
  })

  it('🚨 only a statement that IS a grant/revoke produces an event', () => {
    // The anchor. This SQL contains a complete, well-formed REVOKE — revoke,
    // execute, function, the name, FROM, a role, in order — but it is the
    // ARGUMENT of a cron.schedule call, not a statement. An earlier version of
    // this test used a body with no revoke text in it at all and was vacuous:
    // it passed with the anchor removed, which is how the positive control
    // caught it.
    const sql =
      `SELECT cron.schedule('c', '0 0 * * *', $$revoke execute on function public.f(uuid) from anon$$);\n`
    expect(grantRevokeEvents(sql)).toEqual([])
    // …while the same text AS a statement is read normally.
    expect(grantRevokeEvents(`revoke execute on function public.f(uuid) from anon;`))
      .toContainEqual({ action: 'revoke', fnName: 'f', role: 'anon' })
  })
})

describe('blankQuotedBodies', () => {
  it('preserves length and newlines so offsets still line up', () => {
    const src = `AS $$\nbody\n$$ LANGUAGE sql`
    const out = blankQuotedBodies(src)
    expect(out.length).toBe(src.length)
    expect(out.split('\n').length).toBe(src.split('\n').length)
    expect(out).toContain('LANGUAGE sql')
    expect(out).not.toContain('body')
  })

  it('steps over a dollar body without blanking it when dollar:false', () => {
    const src = `DO $$ EXECUTE 'CREATE TABLE public.t (id int)' $$;`
    expect(blankQuotedBodies(src, { dollar: false })).toContain('CREATE TABLE public.t')
    expect(blankQuotedBodies(src)).not.toContain('CREATE TABLE public.t')
  })
})

// ---------------------------------------------------------------------------
describe('table guard — the silent shapes', () => {
  const ungranted = (sql: string, name: string) =>
    analyzeTable(sql).some((r) => r.object === name && !r.ok)

  it('does not read a GRANT out of COMMENT ON prose', () => {
    const sql =
      `CREATE TABLE public.t (id uuid primary key);\n` +
      `COMMENT ON TABLE public.t IS 'Server-only. We deliberately grant no client access on t.';\n`
    expect(hasGrant(stripSqlComments(sql), 't')).toBe(false)
    expect(ungranted(sql, 't')).toBe(true)
    // …a real GRANT in the same file still counts.
    const good = sql + `GRANT SELECT ON TABLE public.t TO anon;\n`
    expect(hasGrant(stripSqlComments(good), 't')).toBe(true)
  })

  it('keeps reading a CREATE TABLE issued from a DO block', () => {
    const sql = `DO $do$ BEGIN EXECUTE 'CREATE TABLE public.t (id uuid)'; END $do$;\n`
    expect(findCreatedTables(sql).map((t) => t.name)).toContain('t')
    expect(ungranted(sql, 't')).toBe(true)
  })

  it('🚨 …and reads the GRANT that answers for it from the same DO block', () => {
    // The `{ dollar: false }` half of grantScanText. Blanking dollar bodies for
    // the grant scan would see the CREATE (findCreatedTables reads the raw
    // statement) but not the GRANT, and report a correctly-granted table. The
    // asymmetry is the bug; the two must read the same text. Without this the
    // option was untestable — the positive control said so.
    const sql =
      `DO $do$ BEGIN\n` +
      `  EXECUTE 'CREATE TABLE public.t (id uuid)';\n` +
      `  EXECUTE 'GRANT SELECT ON TABLE public.t TO anon';\n` +
      `END $do$;\n`
    expect(ungranted(sql, 't')).toBe(false)
  })

  it('does not let the blanket branch cross a semicolon', () => {
    const sql =
      `CREATE TABLE public.t (id uuid primary key);\n` +
      `GRANT USAGE ON SCHEMA public TO anon, authenticated;\n` +
      `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;\n`
    expect(ungranted(sql, 't')).toBe(true)
    // …a genuine blanket GRANT, in one statement, is still an explicit decision.
    const blanket =
      `CREATE TABLE public.t2 (id uuid primary key);\n` +
      `GRANT SELECT ON ALL TABLES IN SCHEMA public TO anon;\n`
    expect(ungranted(blanket, 't2')).toBe(false)
  })

  it('sees a desugared serial column', () => {
    expect(hasSerialColumn(`id bigint NOT NULL DEFAULT nextval('public.s'::regclass)`)).toBe(true)
    expect(hasSerialColumn('id bigserial primary key')).toBe(true)
    // …and does not invent one out of an ordinary column list.
    expect(hasSerialColumn('id uuid primary key, note text')).toBe(false)
  })

  it('skips a pg_temp-qualified table', () => {
    expect(findCreatedTables('CREATE TABLE pg_temp.t (id int);').length).toBe(0)
    // …but not a real table whose name merely begins the same way.
    expect(findCreatedTables('CREATE TABLE pg_temp_stats (id int);').map((t) => t.name))
      .toEqual(['pg_temp_stats'])
  })
})

describe('table guard — the loud shapes', () => {
  it('accepts a blanket ALL SEQUENCES grant', () => {
    const code = `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated;`
    expect(hasSequenceGrant(code, 't')).toBe(true)
    // …and a per-sequence grant for a DIFFERENT table still does not count.
    expect(hasSequenceGrant(`GRANT USAGE ON SEQUENCE public.other_id_seq TO anon;`, 't')).toBe(false)
  })
})

describe('both grant guards accept the SAME opt-out spellings', () => {
  const spellings = [
    ['hyphen', 'f - because'],
    ['em dash', 'f — because'],
    ['en dash', 'f – because'],
    ['colon', 'f: because'],
    ['schema-qualified', 'public.f — because'],
  ] as const
  for (const [label, body] of spellings) {
    it(`definer + table read the ${label} form`, () => {
      expect(definerOptOuts(`-- definer-grant-ok: ${body}\n`).has('f')).toBe(true)
      expect(tableOptOuts(`-- table-grant-ok: ${body.replace('f', 'f')}\n`).has('f')).toBe(true)
    })
  }

  it('both read a block-comment marker', () => {
    expect(definerOptOuts(`/* definer-grant-ok: f — because */\n`).has('f')).toBe(true)
    expect(tableOptOuts(`/* table-grant-ok: f — because */\n`).has('f')).toBe(true)
  })

  it('🚨 neither accepts a marker with NO reason', () => {
    // The comment terminator must not satisfy the mandatory reason — the #1041
    // hole. Auditability is the entire value of an in-place opt-out.
    expect(definerOptOuts(`/* definer-grant-ok: f — */\n`).has('f')).toBe(false)
    expect(tableOptOuts(`/* table-grant-ok: f — */\n`).has('f')).toBe(false)
    expect(definerOptOuts(`-- definer-grant-ok: f —\n`).has('f')).toBe(false)
    expect(tableOptOuts(`-- table-grant-ok: f —\n`).has('f')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
describe('tap guard — sizes that are already >= 44px', () => {
  const sizes = ['h-11', 'h-14', 'min-h-12', 'min-h-[2.75rem]', 'min-h-[56px]', 'size-11']
  for (const cls of sizes) {
    it(`accepts ${cls}`, () => expect(HAS_LITERAL_44.test(`px-3 ${cls} rounded`)).toBe(true))
  }

  const under = ['h-9', 'h-10', 'min-h-10', 'min-h-[40px]', 'min-h-[2.5rem]', 'size-9', 'max-h-11']
  for (const cls of under) {
    it(`still refuses ${cls}`, () => expect(HAS_LITERAL_44.test(`px-3 ${cls} rounded`)).toBe(false))
  }

  it('🚨 keeps the wrong-constant passes in lockstep', () => {
    // Widening "is it 44px" without widening these would turn a false RED on a
    // select / table-cell / inline box into a silent PASS.
    expect(MIN_HEIGHT_TAP.test('min-h-12')).toBe(true)
    expect(MIN_HEIGHT_TAP.test('h-11')).toBe(false) // a height is not a min-height
    expect(HAS_HEIGHT_44.test('min-h-12')).toBe(false) // …and vice versa
    expect(INLINE_INEFFECTIVE_SIZE.test('min-h-14')).toBe(true)
    expect(INLINE_INEFFECTIVE_SIZE.test('h-14')).toBe(true)
    expect(INLINE_INEFFECTIVE_SIZE.test('size-11')).toBe(true)
    expect(INLINE_INEFFECTIVE_SIZE.test('px-3 py-2')).toBe(false)
  })
})

describe('tap guard — display:none via Tailwind', () => {
  it('treats an unconditionally hidden element as having no target', () => {
    expect(IS_DISPLAY_NONE('hidden')).toBe(true)
    expect(IS_DISPLAY_NONE('sr-only')).toBe(false)
  })

  it('🚨 does NOT exempt the desktop-only idiom', () => {
    // `hidden md:block` renders — 45 markers in this tree are exactly that, and
    // exempting them would convert the largest legitimate opt-out cluster in
    // the guard into a silent pass.
    expect(IS_DISPLAY_NONE('hidden md:block')).toBe(false)
    expect(IS_DISPLAY_NONE('hidden lg:flex')).toBe(false)
    expect(IS_DISPLAY_NONE('hidden sm:inline-flex')).toBe(false)
    // …nor the mobile-only one, where `hidden` belongs to a breakpoint.
    expect(IS_DISPLAY_NONE('md:hidden')).toBe(false)
  })
})

describe('tap guard — a propagation-only handler is not a control', () => {
  it('reads the bare form and the ternary-guarded form alike', () => {
    expect(isPropagationOnly('(e) => e.stopPropagation()')).toBe(true)
    expect(isPropagationOnly('inline ? undefined : (e) => e.stopPropagation()')).toBe(true)
    expect(isPropagationOnly('a ? (e) => e.stopPropagation() : (e) => e.preventDefault()')).toBe(true)
  })

  it('🚨 refuses a conditional where ANY arm does real work', () => {
    // Polarity is inverted here: a hit SKIPS the element, so over-accepting is
    // a silent fail-open. Every arm must be inert — the intersection, not the
    // union that localClassConsts takes.
    expect(isPropagationOnly('inline ? onClose : (e) => e.stopPropagation()')).toBe(false)
    expect(isPropagationOnly('a ? (e) => e.stopPropagation() : (e) => save(e)')).toBe(false)
    expect(isPropagationOnly('(e) => { e.stopPropagation(); save() }')).toBe(false)
    expect(isPropagationOnly('handleClick')).toBe(false)
    expect(isPropagationOnly(null)).toBe(false)
  })
})

describe('tap guard — expandTag reads identifiers, not string contents', () => {
  const consts = localClassConsts(`const active = cn('bg-blue-50 p-2', TAP_ALWAYS)`, {})

  it('🚨 does not pull a constant in through an attribute VALUE', () => {
    const tag = `<button className="p-1" data-state="active" onClick={go}>`
    expect(expandTag(tag, consts)).not.toContain('TAP_ALWAYS')
  })

  it('still resolves a genuine reference, including inside a template literal', () => {
    expect(expandTag(`<button className={active}>`, consts)).toContain('TAP_ALWAYS')
    expect(expandTag('<button className={`${active} p-1`}>', consts)).toContain('TAP_ALWAYS')
    expect(expandTag(`<button className={cn(active, 'p-1')}>`, consts)).toContain('TAP_ALWAYS')
  })
})
