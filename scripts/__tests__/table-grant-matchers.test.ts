// Unit test for the new-table GRANT guard's matchers
// (`scripts/lib/table-grant-matchers.mjs`, used by `npm run lint:table-grants`).
//
// **Why this file exists: this guard's bugs are silent by construction.** A
// matcher that never manages to see a `CREATE TABLE`, or that treats every file
// as already granted, prints the same "new-table GRANT guard: OK" as one that
// inspected every statement — the failure shape `definer-grant-matchers.test.ts`
// and `view-invoker-matchers.test.ts` were both written to pin. So the
// assertions below are dominated by NEGATIVES: what must NOT be seen, and what
// must NOT be treated as granted.
//
// The whole-history positive control lives outside this file, and it was run:
// drive the matchers over all of supabase/migrations with no BASELINE filter
// and they flag **84** objects as ungranted while recognising **127** as
// granted in their own file, across 155 migrations. Both numbers matter. A
// matcher stuck at "always granted" reports 0 flagged; one stuck at "never
// granted" reports 0 clean; one that had gone blind to CREATE TABLE reports
// neither. The 84 are not a backlog — they were created under the permissive
// default this workstream removed, which is exactly why BASELINE grandfathers
// them.

import { describe, it, expect } from 'vitest'
import {
  columnBody,
  findCreatedTables,
  findCreatedSequences,
  hasGrant,
  hasSerialColumn,
  optOuts,
  analyzeMigrationSql,
} from '../lib/table-grant-matchers.mjs'

const PLAIN = `CREATE TABLE public.widget (id uuid PRIMARY KEY, name text);`

describe('analyzeMigrationSql — the happy paths', () => {
  it('flags a CREATE TABLE with no GRANT anywhere in the file', () => {
    const [r] = analyzeMigrationSql(PLAIN)
    expect(r.object).toBe('widget')
    expect(r.kind).toBe('table')
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('ships with no GRANT')
    expect(r.reason).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.widget')
  })

  it('passes once the same file grants on it', () => {
    const sql = `${PLAIN}\nGRANT SELECT ON TABLE public.widget TO authenticated;`
    expect(analyzeMigrationSql(sql).every((r) => r.ok)).toBe(true)
  })

  it('passes a deliberately closed table granted only to service_role', () => {
    const sql = `${PLAIN}\nGRANT ALL ON TABLE public.widget TO service_role;`
    const [r] = analyzeMigrationSql(sql)
    expect(r.ok).toBe(true)
  })

  // An opted-out object drops out of the findings entirely, matching
  // definer-grant-matchers. Asserted as "no finding for it" rather than
  // "a finding that says ok", because the latter would pass just as happily if
  // the matcher had stopped seeing the CREATE TABLE altogether.
  it('reports nothing for an in-place opt-out that carries a reason', () => {
    const sql = `-- table-grant-ok: widget — internal snapshot, never reached by a client\n${PLAIN}`
    expect(optOuts(sql).has('widget')).toBe(true)
    expect(analyzeMigrationSql(sql).some((r) => r.object === 'widget')).toBe(false)
    // ...and the same file WITHOUT the marker must still produce the finding,
    // or this test proves only that the matcher went blind.
    expect(analyzeMigrationSql(PLAIN).some((r) => r.object === 'widget' && !r.ok)).toBe(true)
  })
})

describe('the ways this guard could fail OPEN', () => {
  // The opt-out is the guard's own bypass. If a bare marker registered, every
  // finding could be waved away without saying why.
  it('does NOT honour an opt-out with no reason', () => {
    const sql = `-- table-grant-ok: widget\n${PLAIN}`
    expect(optOuts(sql).has('widget')).toBe(false)
    expect(analyzeMigrationSql(sql)[0].ok).toBe(false)
  })

  // A DO block is dynamic SQL. If it were skipped, `EXECUTE 'CREATE TABLE …'`
  // would be a silent bypass of the entire rule.
  it('sees a CREATE TABLE inside a DO block', () => {
    const sql = `DO $$ BEGIN EXECUTE 'CREATE TABLE public.sneaky (id int)'; END $$;`
    const [r] = analyzeMigrationSql(sql)
    expect(r.object).toBe('sneaky')
    expect(r.ok).toBe(false)
  })

  // Stopping at the first match per statement would let every later table
  // through unchecked — and report a clean run while doing it.
  it('sees EVERY table in one statement, not just the first', () => {
    const sql = `DO $$ BEGIN
      EXECUTE 'CREATE TABLE public.first_t (id int)';
      EXECUTE 'CREATE TABLE public.second_t (id int)';
    END $$;`
    expect(analyzeMigrationSql(sql).map((r) => r.object)).toEqual(['first_t', 'second_t'])
  })

  // A GRANT mentioned only in a comment is not a GRANT.
  it('does not count a GRANT that lives inside a comment', () => {
    const sql = `${PLAIN}\n-- GRANT SELECT ON TABLE public.widget TO authenticated;`
    expect(analyzeMigrationSql(sql)[0].ok).toBe(false)
  })

  // Substring matching would let a grant on one table silently satisfy another.
  it('does not let a GRANT on guard_shifts satisfy CREATE TABLE guard_shift', () => {
    const sql = `CREATE TABLE public.guard_shift (id int);\nGRANT SELECT ON public.guard_shifts TO authenticated;`
    expect(hasGrant('GRANT SELECT ON public.guard_shifts TO authenticated;', 'guard_shift')).toBe(false)
    expect(analyzeMigrationSql(sql)[0].ok).toBe(false)
  })

  it('flags a standalone CREATE SEQUENCE with no grant', () => {
    const [r] = analyzeMigrationSql(`CREATE SEQUENCE public.ticket_no_seq;`)
    expect(r.kind).toBe('sequence')
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('GRANT USAGE, SELECT ON SEQUENCE public.ticket_no_seq')
  })
})

describe('what is deliberately out of scope', () => {
  it('skips TEMP tables — PostgREST never sees them', () => {
    expect(findCreatedTables(`CREATE TEMP TABLE scratch (id int)`)).toEqual([])
    expect(findCreatedTables(`CREATE TEMPORARY TABLE scratch (id int)`)).toEqual([])
    expect(analyzeMigrationSql(`CREATE TEMP TABLE scratch (id int);`)).toEqual([])
  })

  it('skips a PARTITION OF child — privileges are checked on the table named in the query', () => {
    const sql = `CREATE TABLE public.events_2027 PARTITION OF public.events FOR VALUES FROM ('2027-01-01') TO ('2028-01-01');`
    expect(analyzeMigrationSql(sql)).toEqual([])
  })

  it('does NOT skip an UNLOGGED table — it is still reachable through PostgREST', () => {
    expect(findCreatedTables(`CREATE UNLOGGED TABLE public.fast_t (id int)`)[0].name).toBe('fast_t')
  })

  it('handles IF NOT EXISTS and quoted, schema-qualified names', () => {
    expect(findCreatedTables(`CREATE TABLE IF NOT EXISTS public."Odd_Name" (id int)`)[0].name).toBe('odd_name')
  })
})

describe('the serial / identity split — measured on prod, not assumed', () => {
  // With the table granted and the sequence deliberately not:
  //   bigserial -> INSERT fails 42501 "permission denied for sequence …"
  //   identity  -> INSERT SUCCEEDS
  // Getting this backwards makes the guard demand a grant that does nothing.
  const SERIAL = `CREATE TABLE public.ticket (id bigserial PRIMARY KEY, x text);`
  const IDENT = `CREATE TABLE public.ticket (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, x text);`
  const CLIENT_GRANT = `GRANT SELECT, INSERT ON TABLE public.ticket TO anon, authenticated;`

  it('flags a serial table granted to clients with no sequence grant', () => {
    const [r] = analyzeMigrationSql(`${SERIAL}\n${CLIENT_GRANT}`)
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('permission denied for sequence')
  })

  it('passes once the sequence is granted too', () => {
    const sql = `${SERIAL}\n${CLIENT_GRANT}\nGRANT USAGE, SELECT ON SEQUENCE public.ticket_id_seq TO anon, authenticated;`
    expect(analyzeMigrationSql(sql)[0].ok).toBe(true)
  })

  it('does NOT demand a sequence grant for an IDENTITY column', () => {
    expect(hasSerialColumn('id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, x text')).toBe(false)
    expect(analyzeMigrationSql(`${IDENT}\n${CLIENT_GRANT}`)[0].ok).toBe(true)
  })

  it('does NOT demand a sequence grant when only service_role is granted', () => {
    const sql = `${SERIAL}\nGRANT ALL ON TABLE public.ticket TO service_role;`
    expect(analyzeMigrationSql(sql)[0].ok).toBe(true)
  })
})

describe('columnBody — paren balancing', () => {
  it('balances nested parens in column definitions', () => {
    const sql = `CREATE TABLE public.t (amount numeric(10,2), kind text CHECK (kind IN ('a','b')))`
    const body = columnBody(sql, sql.indexOf('public.t') + 'public.t'.length)
    expect(body).toContain('numeric(10,2)')
    expect(body).toContain(`kind IN ('a','b')`)
  })

  // The reason columnBody requires the `(` to be the NEXT non-whitespace
  // character: otherwise a paren scraped out of the SELECT becomes the "body",
  // and a `serial` mentioned in it demands a grant for a nonexistent sequence.
  it('returns empty for CREATE TABLE … AS SELECT', () => {
    const sql = `CREATE TABLE public.t AS SELECT nextval('bigserial_like'::regclass) AS id`
    expect(columnBody(sql, sql.indexOf('public.t') + 'public.t'.length)).toBe('')
    expect(analyzeMigrationSql(`${sql};\nGRANT SELECT ON public.t TO authenticated;`)[0].ok).toBe(true)
  })
})

describe('findCreatedSequences', () => {
  it('finds a schema-qualified sequence and skips a temp one', () => {
    expect(findCreatedSequences(`CREATE SEQUENCE IF NOT EXISTS public.blotter_seq`)[0].name).toBe('blotter_seq')
    expect(findCreatedSequences(`CREATE TEMP SEQUENCE scratch_seq`)).toEqual([])
  })
})
