import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  arrayVariableNames,
  findArrayLiteralAppends,
  literalEnd,
  optOuts,
} from '../lib/array-literal-append-matchers.mjs'
import { BASELINE } from '../lib/array-literal-append-baseline.mjs'

/**
 * Table-driven, the convention serialization-raise-matchers' tests follow:
 *
 *   LIVE     the broken spelling IS seen. Without it a zero result proves
 *            nothing, because a matcher that matched nothing would also report
 *            "no violations" on every SAFE row.
 *   SAFE     the working idioms and inert text yield nothing.
 *   TRAILING a real bare append AFTER inert text is still caught — i.e. the
 *            comment stripper did not swallow the rest of the file.
 *
 * ADD A ROW, never a one-off test.
 */

const body = (inner: string, decl = 'problems text[] := \'{}\';') => `
CREATE OR REPLACE FUNCTION public.f() RETURNS void LANGUAGE plpgsql AS $function$
DECLARE
  ${decl}
BEGIN
${inner}
END;
$function$;
`

const LIVE_FAMILY: { name: string; sql: string }[] = [
  { name: 'bare literal append', sql: `  problems := problems || 'worker_x has no row';` },
  { name: 'no spaces around ||', sql: `  problems := problems||'worker_x has no row';` },
  { name: 'E-string literal', sql: `  problems := problems || E'worker_x\\nhas no row';` },
  { name: 'E-string with an escaped quote', sql: `  problems := problems || E'it\\'s broken';` },
  { name: 'E-string escaped quote hiding a -- (R1-B1)', sql: `  problems := problems || E'it\\'s -- broken';` },
  { name: 'E-string escaped quote then /* (R1-B1)', sql: `  problems := problems || E'it\\'s /* broken';` },
  { name: 'lowercase e-string escaped quote hiding a -- (R1-B1)', sql: `  problems := problems || e'it\\'s -- broken';` },
  { name: 'doubled-quote escape inside the literal', sql: `  problems := problems || 'it''s broken';` },
  { name: 'dollar-quoted literal', sql: `  problems := problems || $x$worker's row is gone$x$;` },
  { name: 'anonymous dollar-quoted literal', sql: `  problems := problems || $$worker's row is gone$$;` },
  { name: 'prepend form', sql: `  problems := 'worker_x has no row' || problems;` },
  { name: 'chained append', sql: `  problems := problems || 'worker_x' || suffix;` },
  { name: 'multiline assignment', sql: `  problems :=\n    problems\n      || 'worker_x has no row';` },
  { name: 'literal on the next line', sql: `  problems := problems ||\n    'worker_x has no row';` },
  { name: 'uppercase variable name', sql: `  PROBLEMS := Problems || 'worker_x has no row';` },
  { name: 'different target, array operand', sql: `  other := problems || 'worker_x has no row';` },
  { name: 'prepend onto an array-cast array (R2-B1)', sql: `  problems := 'broken' || problems::text[];` },
  { name: 'prepend onto a multi-dim array cast (R2-B1)', sql: `  problems := 'broken' || problems::text[][];` },
  { name: 'prepend onto a spaced array cast (R2-B1)', sql: `  problems := 'broken' || problems :: text [];` },
  { name: 'prepend onto an ARRAY-keyword cast (R2-B1)', sql: `  problems := 'broken' || problems::varchar ARRAY;` },
  { name: 'prepend onto a spaced slice (R2-B1)', sql: `  problems := 'broken' || problems [1:2];` },
  { name: 'prepend onto a slice (R2-B1)', sql: `  problems := 'broken' || problems[1:2];` },
  { name: 'prepend onto an open-ended slice (R2-B1)', sql: `  problems := 'broken' || problems[2:];` },
  { name: 'append onto an array-cast array (R2-B1)', sql: `  problems := problems::text[] || 'broken';` },
  { name: 'append onto an ARRAY-keyword cast (R2-B1)', sql: `  problems := problems::text ARRAY || 'broken';` },
  { name: 'append onto a slice (R2-B1)', sql: `  problems := problems[1:2] || 'broken';` },
  { name: 'append onto a spaced slice (R2-B1)', sql: `  problems := problems [1:2] || 'broken';` },
  { name: 'prepend onto a slice cast to an array (R3-B1)', sql: `  problems := 'p' || problems[1:2]::text[];` },
  { name: 'prepend onto an element cast to an array (R3-B1)', sql: `  problems := 'p' || problems[1]::text[];` },
  { name: 'cast AFTER a chained operator is too late', sql: `  problems := problems || 'a' || 'b'::text;` },
]

// Every array declaration spelling the collector must understand, each paired
// with a bare append so a missed declaration shows up as a missing finding.
const DECL_FAMILY: { name: string; decl: string }[] = [
  { name: 'text[] with default', decl: `problems text[] := '{}';` },
  { name: 'text[] no default', decl: `problems text[];` },
  { name: 'varchar[]', decl: `problems varchar[];` },
  { name: 'varchar(20)[]', decl: `problems varchar(20)[];` },
  { name: 'numeric(10,2)[]', decl: `problems numeric(10,2)[];` },
  { name: 'uuid[] sized', decl: `problems uuid[3];` },
  { name: 'schema-qualified type', decl: `problems public.my_type[];` },
  { name: 'double precision[]', decl: `problems double precision[];` },
  { name: 'timestamp with time zone[]', decl: `problems timestamp with time zone[];` },
  { name: 'two-dimensional', decl: `problems text[][];` },
  { name: 'text ARRAY', decl: `problems text ARRAY;` },
  { name: 'text ARRAY[3]', decl: `problems text ARRAY[3];` },
  { name: 'lowercase array keyword', decl: `problems text array := '{}';` },
]

const SAFE_FAMILY: { name: string; sql: string }[] = [
  { name: 'format()', sql: `  problems := problems || format('worker_x has no row');` },
  { name: 'format() with args', sql: `  problems := problems || format('%s has no row', w);` },
  { name: '::text cast', sql: `  problems := problems || 'worker_x has no row'::text;` },
  { name: '::text cast with a space', sql: `  problems := problems || 'worker_x has no row' ::text;` },
  { name: 'cast of a literal containing doubled quotes', sql: `  problems := problems || 'it''s broken'::text;` },
  { name: 'dollar-quoted + cast', sql: `  problems := problems || $x$it's broken$x$::text;` },
  { name: 'ARRAY[] constructor', sql: `  problems := problems || ARRAY['worker_x has no row'];` },
  { name: 'array_append()', sql: `  problems := array_append(problems, 'worker_x has no row');` },
  { name: 'parenthesised expression', sql: `  problems := problems || ( 'worker_x ' || w );` },
  { name: 'parenthesised literal', sql: `  problems := problems || ('worker_x has no row'::text);` },
  { name: 'array element is text', sql: `  msg := problems[1] || 'worker_x has no row';` },
  { name: 'prepend onto a ::text-cast array is a scalar (R1-B3)', sql: `  msg := 'prefix' || problems::text;` },
  { name: 'prepend onto an indexed element, spaced (R1-B3)', sql: `  msg := 'prefix' || problems [1];` },
  { name: 'prepend onto an indexed element (R1-B3)', sql: `  msg := 'prefix' || problems[1];` },
  { name: 'append onto a ::text-cast array is a scalar (R2-B1)', sql: `  msg := problems::text || 'broken';` },
  { name: 'append onto an indexed element (R2-B1)', sql: `  msg := problems[1] || 'broken';` },
  { name: 'append onto an indexed element, spaced (R2-B1)', sql: `  msg := problems [1] || 'broken';` },
  { name: 'append onto a multi-subscript element (R2-B1)', sql: `  msg := problems[1][2] || 'broken';` },
  { name: 'prepend onto a slice cast to text is a scalar (R3-B1)', sql: `  msg := 'prefix' || problems[1:2]::text;` },
  { name: 'prepend onto a spaced slice cast to text is a scalar (R3-B1)', sql: `  msg := 'p' || problems [1:2]::text;` },
  { name: 'a cast inside the subscript is not a slice (R2-B1)', sql: `  msg := 'prefix' || problems[i::int];` },
  { name: 'array || array variable', sql: `  problems := problems || more;` },
  { name: 'array || typed array literal', sql: `  problems := problems || '{a,b}'::text[];` },
  { name: 'line comment', sql: `  -- problems := problems || 'worker_x has no row';` },
  { name: 'block comment', sql: `  /* problems := problems || 'worker_x has no row'; */` },
  { name: 'nested block comment', sql: `  /* outer /* inner */ problems := problems || 'x'; */` },
  { name: 'trailing comment containing the pattern', sql: `  RETURN; -- problems := problems || 'x'` },
]

describe('findArrayLiteralAppends — LIVE: the broken spelling is seen', () => {
  for (const row of LIVE_FAMILY) {
    it(`sees ${row.name}`, () => {
      const hits = findArrayLiteralAppends(body(row.sql))
      expect(hits.length, `no finding for: ${row.sql}`).toBe(1)
    })
  }

  it('classifies append vs prepend', () => {
    expect(findArrayLiteralAppends(body(`  problems := problems || 'x';`))[0].kind).toBe('append')
    expect(findArrayLiteralAppends(body(`  problems := 'x' || problems;`))[0].kind).toBe('prepend')
  })
})

describe('findArrayLiteralAppends — every array declaration spelling is collected', () => {
  for (const row of DECL_FAMILY) {
    it(`collects ${row.name}`, () => {
      const hits = findArrayLiteralAppends(body(`  problems := problems || 'x';`, row.decl))
      expect(hits, `declaration not recognised: ${row.decl}`).toHaveLength(1)
    })
  }

  it('collects function parameters and table columns by the same rule', () => {
    const names = arrayVariableNames(
      `CREATE FUNCTION f(p_ids uuid[], p_x text) RETURNS text[] AS $$ $$;\nCREATE TABLE t (id int, tags text[] NOT NULL);`,
    )
    expect(names.has('p_ids')).toBe(true)
    expect(names.has('tags')).toBe(true)
    expect(names.has('p_x')).toBe(false)
  })
})

describe('findArrayLiteralAppends — SAFE: working idioms and inert text yield nothing', () => {
  for (const row of SAFE_FAMILY) {
    it(`ignores ${row.name}`, () => {
      expect(findArrayLiteralAppends(body(row.sql, `problems text[] := '{}'; msg text; more text[]; w text; suffix text;`))).toEqual([])
    })
  }

  it('ignores a text-typed accumulator', () => {
    const sql = body(`  msg := msg || 'worker_x has no row';`, `msg text := '';`)
    expect(findArrayLiteralAppends(sql)).toEqual([])
  })

  it('ignores a text accumulator in a file that also has an unrelated array', () => {
    const sql = body(`  msg := msg || 'worker_x has no row';`, `msg text := ''; ids uuid[];`)
    expect(findArrayLiteralAppends(sql)).toEqual([])
  })

  it('ignores a plain-text file with no array at all', () => {
    expect(findArrayLiteralAppends(`select 'a' || 'b';`)).toEqual([])
  })

  it('is not fooled by "--" inside a string literal (the append after it is still seen)', () => {
    const sql = body(`  msg := 'a -- b';\n  problems := problems || 'worker_x has no row';`)
    expect(findArrayLiteralAppends(sql)).toHaveLength(1)
  })
})

describe('findArrayLiteralAppends — TRAILING: a real append after inert text is still caught', () => {
  for (const row of SAFE_FAMILY.filter((r) => /comment/.test(r.name))) {
    it(`still catches a live append after ${row.name}`, () => {
      const hits = findArrayLiteralAppends(body(`${row.sql}\n  problems := problems || 'real';`))
      expect(hits).toHaveLength(1)
      expect(hits[0].text).toContain("'real'")
    })
  }
})

describe('findArrayLiteralAppends — shape', () => {
  it('reports the ORIGINAL line number (the stripper preserves newlines)', () => {
    const sql = `-- one\n-- two\n-- three\nDO $$ DECLARE problems text[]; BEGIN\nproblems := problems || 'c';\nEND $$;\n`
    expect(findArrayLiteralAppends(sql)[0].line).toBe(5)
  })

  it('finds every site when there are several', () => {
    const sql = body(
      `  problems := problems || 'a';\n  problems := problems || format('b');\n  problems := problems || 'c';`,
    )
    expect(findArrayLiteralAppends(sql).map((h: { line: number }) => h.line)).toHaveLength(2)
  })

  it('reports a snippet that names the offending literal', () => {
    const hit = findArrayLiteralAppends(body(`  problems := problems || 'worker_x has no row';`))[0]
    expect(hit.text).toBe(`problems := problems || 'worker_x has no row'`)
  })

  it('literalEnd handles each literal form and rejects non-literals', () => {
    expect(literalEnd(`'a''b' x`, 0)).toBe(6)
    expect(literalEnd(`E'a\\'b' x`, 0)).toBe(7)
    expect(literalEnd(`$t$a'b$t$ x`, 0)).toBe(9)
    expect(literalEnd(`'unterminated`, 0)).toBe(-1)
    expect(literalEnd(`format('x')`, 0)).toBe(-1)
  })
})

describe('optOuts — subject and reason are both mandatory', () => {
  it('accepts a marker with a subject and a reason', () => {
    expect(optOuts(`-- array-literal-append-ok: my_fn — name reused as text\n`)).toEqual(['my_fn'])
    expect(optOuts(`/* array-literal-append-ok: my_fn : because reasons */`)).toEqual(['my_fn'])
  })

  // THE #1081 FAIL-OPEN: with `\s` instead of `[^\S\n]` the NEXT line's comment
  // supplied the separator and the "reason".
  it('rejects a reasonless marker even when a comment follows on the next line', () => {
    expect(optOuts(`-- array-literal-append-ok: my_fn\n-- any comment at all\n`)).toEqual([])
  })

  it('rejects a separator with no reason, a terminator reason, and a missing subject', () => {
    expect(optOuts(`-- array-literal-append-ok: my_fn —\n`)).toEqual([])
    expect(optOuts(`/* array-literal-append-ok: my_fn — */`)).toEqual([])
    expect(optOuts(`-- array-literal-append-ok: — because reasons\n`)).toEqual([])
  })
})

describe('the real supabase/migrations tree vs the baseline', () => {
  const dir = path.join(process.cwd(), 'supabase', 'migrations')
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
  const counts = new Map<string, number>()
  const texts = new Map<string, string>()
  for (const f of files) {
    const sql = fs.readFileSync(path.join(dir, f), 'utf-8')
    texts.set(f, sql)
    const n = findArrayLiteralAppends(sql).length
    if (n > 0 && optOuts(sql).length === 0) counts.set(`supabase/migrations/${f}`, n)
  }

  it('matches the baseline EXACTLY (more = new site, fewer = the matcher went blind)', () => {
    expect(Object.fromEntries([...counts].sort())).toEqual(BASELINE)
  })

  it('anti-blindness control: the ledgered doc201 migration is really found', () => {
    expect(counts.get('supabase/migrations/20261015120000_doc201_expired_history_snapshots.sql')).toBe(4)
  })

  it('the baseline does not ledger a text-typed accumulator', () => {
    for (const file of Object.keys(BASELINE)) {
      const sql = texts.get(path.basename(file)) as string
      for (const hit of findArrayLiteralAppends(sql)) {
        const v = /^(\w+)/.exec(hit.text)?.[1].toLowerCase() as string
        expect(arrayVariableNames(sql).has(v), `${file}:${hit.line} ${hit.text}`).toBe(true)
      }
    }
  })

  // Mutation proof: the same machinery the CLI uses reacts to a changed file.
  it('adding one bare append to a baselined file raises its count above the baseline', () => {
    const f = 'supabase/migrations/20261015120000_doc201_expired_history_snapshots.sql'
    const sql = texts.get(path.basename(f)) as string
    const mutated = sql.replace(
      /(problems := problems \|\| )'freeze function is executable by anon\/authenticated'/,
      `$1'freeze function is executable by anon/authenticated'; problems := problems || 'one more'`,
    )
    expect(mutated).not.toBe(sql)
    expect(findArrayLiteralAppends(mutated).length).toBe(BASELINE[f as keyof typeof BASELINE] + 1)
  })

  it('removing every bare append from a baselined file drops below the baseline ("fewer")', () => {
    const f = 'supabase/migrations/20261015120000_doc201_expired_history_snapshots.sql'
    const sql = texts.get(path.basename(f)) as string
    const mutated = sql.replace(/problems := problems \|\| ('(?:[^']|'')*')/g, "problems := problems || $1::text")
    expect(mutated).not.toBe(sql)
    expect(findArrayLiteralAppends(mutated).length).toBeLessThan(BASELINE[f as keyof typeof BASELINE])
  })

  it('a brand-new bare append in an unledgered file is a finding the baseline does not allow', () => {
    const hits = findArrayLiteralAppends(body(`  problems := problems || 'new site';`))
    expect(hits.length).toBe(1)
    expect((BASELINE as Record<string, number>)['supabase/migrations/99999999999999_new.sql'] ?? 0).toBe(0)
  })
})
