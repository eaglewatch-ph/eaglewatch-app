import { describe, it, expect } from 'vitest'
import {
  findRetryableRaises,
  optOuts,
  RETRYABLE_SQLSTATES,
} from '../lib/serialization-raise-matchers.mjs'

/**
 * Table-driven, three ways per row — the convention view-invoker-matchers'
 * tests established:
 *
 *   CONTROL  the ordinary spelling IS seen. Without it a zero result proves
 *            nothing, because a matcher that matched nothing would also report
 *            "no violations" on every HIDDEN row.
 *   HIDDEN   the same text, inert (inside a comment), yields nothing.
 *   TRAILING a real raise AFTER the inert text is still caught — i.e. the
 *            stripper did not swallow the rest of the file.
 *
 * ADD A ROW, never a one-off test.
 */

const body = (inner: string) => `
CREATE OR REPLACE FUNCTION public.f() RETURNS void LANGUAGE plpgsql AS $function$
BEGIN
${inner}
END;
$function$;
`

// Every spelling plpgsql accepts for attaching a SQLSTATE to a RAISE.
const LIVE_FAMILY: { name: string; sql: string }[] = [
  { name: "USING ERRCODE = '40001'", sql: `  RAISE EXCEPTION 'conflict' USING ERRCODE = '40001';` },
  { name: 'USING ERRCODE no spaces', sql: `  RAISE EXCEPTION 'conflict' USING ERRCODE='40001';` },
  { name: 'USING ERRCODE across lines', sql: `  RAISE EXCEPTION 'conflict', a, b\n    USING ERRCODE = '40001';` },
  { name: 'condition name in ERRCODE', sql: `  RAISE EXCEPTION 'conflict' USING ERRCODE = 'serialization_failure';` },
  { name: '40P01 deadlock', sql: `  RAISE EXCEPTION 'deadlocked' USING ERRCODE = '40P01';` },
  { name: 'deadlock_detected name', sql: `  RAISE EXCEPTION 'x' USING ERRCODE = 'deadlock_detected';` },
  { name: 'SQLSTATE form', sql: `  RAISE EXCEPTION SQLSTATE '40001';` },
  { name: 'bare condition-name form', sql: `  RAISE EXCEPTION serialization_failure;` },
  { name: 'ERRCODE alongside other USING options', sql: `  RAISE EXCEPTION 'c' USING HINT = 'reload', ERRCODE = '40001';` },
  { name: 'lowercase keywords', sql: `  raise exception 'c' using errcode = '40001';` },
]

// Text that LOOKS like a raise but is inert. This is the half that matters:
// several migrations discuss the incident, and the one that FIXED it quotes the
// old RAISE verbatim in its header.
const HIDDEN_FAMILY: { name: string; sql: string }[] = [
  { name: 'line comment quoting the raise', sql: `-- RAISE EXCEPTION 'c' USING ERRCODE = '40001';` },
  { name: 'indented line comment', sql: `--       USING ERRCODE = '40001';` },
  { name: 'block comment', sql: `/* RAISE EXCEPTION 'c' USING ERRCODE = '40001'; */` },
  { name: 'nested block comment', sql: `/* outer /* inner USING ERRCODE = '40001' */ still comment */` },
  { name: 'comment inside a plpgsql body', sql: body(`  -- USING ERRCODE = '40001' is what this used to do\n  RETURN;`) },
  { name: 'prose mentioning the bare code', sql: `-- 8,638,005 errors with SQLSTATE 40001 in 24h` },
]

describe('findRetryableRaises — CONTROL: the ordinary spelling is seen', () => {
  for (const row of LIVE_FAMILY) {
    it(`sees ${row.name}`, () => {
      const hits = findRetryableRaises(body(row.sql))
      expect(hits.length, `no finding for: ${row.sql}`).toBeGreaterThan(0)
    })
  }
})

describe('findRetryableRaises — HIDDEN: inert text yields nothing', () => {
  for (const row of HIDDEN_FAMILY) {
    it(`ignores ${row.name}`, () => {
      expect(findRetryableRaises(row.sql)).toEqual([])
    })
  }
})

describe('findRetryableRaises — TRAILING: a real raise after inert text is still caught', () => {
  for (const row of HIDDEN_FAMILY) {
    it(`still catches a live raise after ${row.name}`, () => {
      const sql = `${row.sql}\n${body(`  RAISE EXCEPTION 'real' USING ERRCODE = '40001';`)}`
      const hits = findRetryableRaises(sql)
      expect(hits.length).toBe(1)
      expect(hits[0].code).toBe('40001')
    })
  }
})

describe('findRetryableRaises — shape', () => {
  it('reports the ORIGINAL line number (the stripper preserves newlines)', () => {
    const sql = `-- one\n-- two\n-- three\nRAISE EXCEPTION 'c' USING ERRCODE = '40001';\n`
    expect(findRetryableRaises(sql)[0].line).toBe(4)
  })

  it('counts one RAISE once even when two patterns match it', () => {
    // `RAISE EXCEPTION SQLSTATE '40001'` matches both the SQLSTATE form and,
    // were it not deduped, could double-count. The baseline counts raises.
    expect(findRetryableRaises(body(`  RAISE EXCEPTION SQLSTATE '40001';`))).toHaveLength(1)
  })

  it('finds every raise when there are several', () => {
    const sql = body(
      `  IF a THEN RAISE EXCEPTION 'x' USING ERRCODE = '40001';\n` +
        `  ELSE RAISE EXCEPTION 'y' USING ERRCODE = '40P01';\n  END IF;`,
    )
    expect(findRetryableRaises(sql).map((h: { code: string }) => h.code)).toEqual(['40001', '40p01'])
  })

  it('leaves an unrelated SQLSTATE alone', () => {
    expect(findRetryableRaises(body(`  RAISE EXCEPTION 'dup' USING ERRCODE = '23505';`))).toEqual([])
    expect(findRetryableRaises(body(`  RAISE EXCEPTION 'bad date' USING ERRCODE = '22007';`))).toEqual([])
  })

  it('is not fooled by the code appearing in an unrelated string', () => {
    expect(findRetryableRaises(body(`  PERFORM log('rollback count 40001');`))).toEqual([])
  })

  it('names both retryable SQLSTATEs', () => {
    expect(RETRYABLE_SQLSTATES['40001']).toBe('serialization_failure')
    expect(RETRYABLE_SQLSTATES['40P01']).toBe('deadlock_detected')
  })
})

describe('optOuts — subject and reason are both mandatory', () => {
  it('accepts a marker with a subject and a reason', () => {
    expect(optOuts(`-- serialization-raise-ok: my_fn — a genuine retry contract\n`)).toEqual(['my_fn'])
    expect(optOuts(`-- serialization-raise-ok: my_fn - because reasons\n`)).toEqual(['my_fn'])
    expect(optOuts(`/* serialization-raise-ok: my_fn : because reasons */`)).toEqual(['my_fn'])
  })

  // THE #1081 FAIL-OPEN. With `\s` instead of `[^\S\n]` the separator search runs
  // off the end of the line and the NEXT comment's `--` supplies both the
  // separator and the non-space "reason". Every migration has a following
  // comment, so the reason was never mandatory in three guards at once.
  it('rejects a reasonless marker even when a comment follows on the next line', () => {
    expect(optOuts(`-- serialization-raise-ok: my_fn\n-- any comment at all\n`)).toEqual([])
  })

  it('rejects a marker with a separator but no reason', () => {
    expect(optOuts(`-- serialization-raise-ok: my_fn —\n`)).toEqual([])
  })

  it('rejects a block-comment terminator as the reason', () => {
    expect(optOuts(`/* serialization-raise-ok: my_fn — */`)).toEqual([])
  })

  it('rejects a marker with no subject', () => {
    expect(optOuts(`-- serialization-raise-ok: — because reasons\n`)).toEqual([])
  })

  it('finds nothing in a file with no marker', () => {
    expect(optOuts(body(`  RAISE EXCEPTION 'c' USING ERRCODE = '40001';`))).toEqual([])
  })
})
