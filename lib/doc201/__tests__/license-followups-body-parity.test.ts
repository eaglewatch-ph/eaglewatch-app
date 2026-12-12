// lib/doc201/__tests__/license-followups-body-parity.test.ts
//
// Migration 20261107140000 re-creates three long SQL functions and one view. A re-typed body silently drops whatever the live
// function had accumulated (the 20260825 trap), so this test extracts each statement from the old and the new migration and asserts
//   doc201_apply_renewal      new === old with the marked CAS block stripped and the two enumerated SET lines reverted
//   doc201_expired_counts_asof / ..._backlog_by_detachment   new === old with exactly ONE enumerated replacement (the lesc_counts WHERE)
//   v_expiring_document_records   new === the 20260727140000 definition + the appended column (+ the reloption)
// Anything else that drifted (a filter, a join, an attribute line, a grant) fails here.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const MIGRATIONS = join(process.cwd(), 'supabase/migrations')
const read = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8')

const NEW_MIGRATION = read('20261107140000_doc201_license_followups.sql')

/** The whole `CREATE OR REPLACE FUNCTION public.<name>(` ... `$$;` statement, header and attribute lines included. */
function functionStatement(sql: string, name: string): string {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`)
  expect(start, `CREATE OR REPLACE FUNCTION public.${name} not found`).toBeGreaterThanOrEqual(0)
  const end = sql.indexOf('\n$$;', start)
  expect(end, `end of ${name} body not found`).toBeGreaterThan(start)
  return sql.slice(start, end + '\n$$;'.length)
}

const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1

const BEGIN = '-- BEGIN doc201-renewal-license-cas'
const END = '-- END doc201-renewal-license-cas'
const ISSUE = 'doc201-event-issue-date'
const ISSUE_BEGIN = `-- BEGIN ${ISSUE}`
const ISSUE_END = `-- END ${ISSUE}`

/**
 * Drop every marked block of the named kinds, marker lines included. Markers must pair up and never nest. `replacements` (by block
 * name, in order of appearance) puts the OLD statement back where a block replaced one (the event INSERTs gain a column, so pure
 * stripping cannot reproduce them): the enumerated, load-bearing substitutions.
 */
function stripBlocks(
  stmt: string,
  names: string[] = ['doc201-renewal-license-cas'],
  replacements: Record<string, string[]> = {},
): { text: string; blocks: number } {
  const out: string[] = []
  let inBlock: string | null = null
  let blocks = 0
  const used: Record<string, number> = {}
  for (const line of stmt.split('\n')) {
    const t = line.trim()
    const begin = /^-- BEGIN (doc201-[a-z-]+)$/.exec(t)
    const end = /^-- END (doc201-[a-z-]+)$/.exec(t)
    if (begin && names.includes(begin[1])) {
      expect(inBlock, 'nested BEGIN marker').toBeNull()
      inBlock = begin[1]
      blocks++
      const list = replacements[begin[1]]
      if (list) {
        const i = (used[begin[1]] = (used[begin[1]] ?? -1) + 1)
        expect(list.length, `more ${begin[1]} blocks than replacements`).toBeGreaterThan(i)
        if (list[i] !== '') out.push(list[i])
      }
    } else if (end && names.includes(end[1])) {
      expect(inBlock, 'END marker without BEGIN').toBe(end[1])
      inBlock = null
    } else if (inBlock === null) {
      out.push(line)
    }
  }
  expect(inBlock, 'unterminated marked block').toBeNull()
  for (const [n, list] of Object.entries(replacements)) expect(used[n] ?? -1, `fewer ${n} blocks than replacements`).toBe(list.length - 1)
  return { text: out.join('\n'), blocks }
}

/** The hand-renewal arm: an expired doc whose expiry a person moved into the future, by the edit's Manila day. */
const MANUAL_ARM = (indent: string) =>
  `(ev.kind = 'manual_edit'\n` +
  `${indent}AND ev.old_expiry < (ev.created_at AT TIME ZONE 'Asia/Manila')::date\n` +
  `${indent}AND ev.new_expiry >= (ev.created_at AT TIME ZONE 'Asia/Manila')::date)`

const LESC_TYPE = `(SELECT dt.id FROM public.document_types dt WHERE dt.key = 'security_license')`
const LESC_VALIDITY = `(SELECT dt.default_validity_months FROM public.document_types dt WHERE dt.key = 'security_license')`
/** A: the event's own issue date when the writer recorded one, else the inferred new_expiry - default_validity_months. */
const HISTORY_ISSUE = (validity: string, indent: string) =>
  `COALESCE(ev.new_issue_date,\n${indent}(ev.new_expiry - make_interval(months => ${validity}))::date)`

/** The renewal event INSERT as 20260911140000 wrote it: the A block replaces it with the same statement plus new_issue_date. */
const OLD_RENEWAL_EVENT_INSERT = [
  '  INSERT INTO public.employee_document_events',
  '    (submission_id, employee_id, document_type_id, kind, old_expiry, new_expiry)',
  '  VALUES',
  '    (v_submission_id, v_employee_id, v_document_type_id, v_event_kind, v_old_expiry, v_new_expiry);',
].join('\n')
const RENEWAL_NAMES = ['doc201-renewal-license-cas', ISSUE]
const RENEWAL_BACK = { [ISSUE]: [OLD_RENEWAL_EVENT_INSERT] }

describe('20261107140000 doc201_apply_renewal: the old body plus a marked CAS block, a marked event-issue-date block and two SET lines', () => {
  const oldStmt = functionStatement(read('20260911140000_doc201_renewal_issue_date.sql'), 'doc201_apply_renewal')
  const newStmt = functionStatement(NEW_MIGRATION, 'doc201_apply_renewal')

  it('has the marked CAS block between the record upsert and the LESC dual-write, and one event-issue-date block', () => {
    expect(stripBlocks(newStmt).blocks).toBe(1)
    expect(stripBlocks(newStmt, RENEWAL_NAMES, RENEWAL_BACK).blocks).toBe(2)
    expect(stripBlocks(oldStmt, RENEWAL_NAMES).blocks).toBe(0)
    const block = newStmt.slice(newStmt.indexOf(BEGIN), newStmt.indexOf(END))
    expect(newStmt.indexOf('ON CONFLICT (employee_id, document_type_id) DO UPDATE')).toBeLessThan(newStmt.indexOf(BEGIN))
    expect(newStmt.indexOf(END)).toBeLessThan(newStmt.indexOf('-- 2. LESC dual-write'))
    // the CAS: LESC only, JSON-object key only, row lock FOR NO KEY UPDATE, IS DISTINCT FROM (NULL-safe), the named P0001 raise
    expect(block).toContain(`IF v_is_lesc AND jsonb_typeof(p->'prev_license') = 'object' THEN`)
    expect(block).toContain('FOR NO KEY UPDATE')
    expect(block).toContain(`IS DISTINCT FROM (p->'prev_license'->>'expiry_date')::date`)
    expect(block).toContain(`RAISE EXCEPTION 'doc201_license_changed' USING ERRCODE = 'P0001';`)
  })

  it('equals the old body once the marked block is stripped and the two added SET lines are reverted', () => {
    const added = `SET search_path = public\nSET lock_timeout = '10s'\nSET statement_timeout = '30s'\nAS $$`
    const original = `SET search_path = public\nAS $$`
    const text = stripBlocks(newStmt, RENEWAL_NAMES, RENEWAL_BACK).text
    expect(occurrences(text, added), 'the added SET lines must occur exactly once').toBe(1)
    expect(text.replace(added, () => original)).toBe(oldStmt)
  })

  it('the stripped body WITHOUT the SET allowlist, or without putting the old INSERT back, differs (both are load-bearing)', () => {
    expect(stripBlocks(newStmt, RENEWAL_NAMES, RENEWAL_BACK).text).not.toBe(oldStmt)
    const noInsert = stripBlocks(newStmt, RENEWAL_NAMES, { [ISSUE]: [''] }).text
    expect(noInsert.replace(`SET search_path = public\nSET lock_timeout = '10s'\nSET statement_timeout = '30s'\nAS $$`, () => 'SET search_path = public\nAS $$')).not.toBe(oldStmt)
  })

  it('the event-issue-date block records the submitted issue date only when it is before the new expiry (else NULL = inferred)', () => {
    const block = newStmt.slice(newStmt.indexOf(ISSUE_BEGIN), newStmt.indexOf(ISSUE_END))
    expect(block).toContain('(submission_id, employee_id, document_type_id, kind, old_expiry, new_expiry, new_issue_date)')
    expect(block).toContain('CASE WHEN v_issue_date IS NOT NULL AND v_issue_date < v_new_expiry THEN v_issue_date END')
    // it sits at the event INSERT, after the LESC dual-write
    expect(newStmt.indexOf('-- 3. Submission-sourced event')).toBeLessThan(newStmt.indexOf(ISSUE_BEGIN))
    expect(newStmt.indexOf('UPDATE public.employees SET license_expiry_date')).toBeLessThan(newStmt.indexOf(ISSUE_BEGIN))
  })

  it('keeps SECURITY DEFINER and search_path, adds the lock / statement timeouts, and returns void like before', () => {
    for (const line of ['SECURITY DEFINER', 'SET search_path = public', "SET lock_timeout = '10s'", "SET statement_timeout = '30s'"]) {
      expect(newStmt, line).toContain(`\n${line}\n`)
    }
    expect(newStmt).toContain('RETURNS void')
  })

  it('restates service-role-only grants and a comment that describes the CAS', () => {
    expect(NEW_MIGRATION).toContain('REVOKE ALL ON FUNCTION public.doc201_apply_renewal(jsonb) FROM PUBLIC, anon, authenticated;')
    expect(NEW_MIGRATION).toContain('GRANT EXECUTE ON FUNCTION public.doc201_apply_renewal(jsonb) TO service_role;')
    const comment = /COMMENT ON FUNCTION public\.doc201_apply_renewal\(jsonb\) IS([\s\S]*?);\n/.exec(NEW_MIGRATION)
    expect(comment, 'COMMENT not found').not.toBeNull()
    expect(comment![1]).toContain('doc201_license_changed')
    expect(comment![1]).toContain('prev_license')
    expect(comment![1]).toContain('new_issue_date')
  })

  it('the arm-script payload markers wrap exactly the renewal statement, comment and grants', () => {
    const payload = /-- BEGIN doc201-followups-renewal\n([\s\S]*?)\n-- END doc201-followups-renewal/.exec(NEW_MIGRATION)
    expect(payload, 'payload markers not found').not.toBeNull()
    expect(payload![1].startsWith('CREATE OR REPLACE FUNCTION public.doc201_apply_renewal(')).toBe(true)
    expect(payload![1].trimEnd().endsWith('TO service_role;')).toBe(true)
  })
})

describe('20261107140000 LESC history counts: bodies differ from 20261104153000 by exactly the lesc_counts WHERE', () => {
  const prev = read('20261104153000_doc201_manual_edit_renewals.sql')

  it('doc201_expired_counts_asof: one enumerated replacement; the current arm is unchanged', () => {
    const oldBody = functionStatement(prev, 'doc201_expired_counts_asof')
    const newBody = functionStatement(NEW_MIGRATION, 'doc201_expired_counts_asof')
    const from = `    WHERE s.license_expiry_date IS NOT NULL
      AND s.license_expiry_date < p_cutoff
    GROUP BY s.detachment_id`
    const to = `    WHERE (s.license_expiry_date IS NOT NULL
           AND s.license_expiry_date < p_cutoff)
       OR EXISTS (
         SELECT 1
         FROM public.employee_document_events ev
         WHERE ev.employee_id = s.id
           AND ev.document_type_id = ${LESC_TYPE}
           AND (ev.kind = 'renewed' OR ${MANUAL_ARM('                ')})
           AND ev.old_expiry < p_cutoff
           AND ev.new_expiry IS NOT NULL
           AND ${HISTORY_ISSUE(LESC_VALIDITY, '                        ')} >= p_cutoff
       )
    GROUP BY s.detachment_id`
    expect(occurrences(oldBody, from)).toBe(1)
    expect(newBody).not.toBe(oldBody)
    expect(newBody).toBe(oldBody.replace(from, () => to))
    // validity and type are SCALAR subqueries, never a joined CTE (a database without the row would empty the whole LESC branch)
    expect(newBody).not.toMatch(/JOIN public\.document_types[^\n]*security_license/)
    expect(occurrences(newBody, LESC_VALIDITY)).toBe(1)
    // scope is one row per employee, so the history arm cannot double count
    expect(newBody).toContain('SELECT e.id, e.detachment_id, e.license_expiry_date')
  })

  it('doc201_expired_backlog_by_detachment: one enumerated replacement; today stays ground truth, filters kept', () => {
    const oldBody = functionStatement(prev, 'doc201_expired_backlog_by_detachment')
    const newBody = functionStatement(NEW_MIGRATION, 'doc201_expired_backlog_by_detachment')
    const from = `    WHERE e.license_expiry_date IS NOT NULL
      AND e.license_expiry_date < c.cutoff
      AND e.status NOT IN`
    const to = `    WHERE (
        (e.license_expiry_date IS NOT NULL AND e.license_expiry_date < c.cutoff)
        OR (c.cutoff < p_today AND EXISTS (
          SELECT 1
          FROM public.employee_document_events ev
          WHERE ev.employee_id = e.id
            AND ev.document_type_id = ${LESC_TYPE}
            AND ev.old_expiry IS NOT NULL
            AND (ev.kind = 'renewed' OR ${MANUAL_ARM('                 ')})
            AND ev.old_expiry < c.cutoff
            AND ev.new_expiry IS NOT NULL
            AND ${HISTORY_ISSUE(LESC_VALIDITY, '                         ')} >= c.cutoff
        ))
      )
      AND e.status NOT IN`
    expect(occurrences(oldBody, from)).toBe(1)
    expect(newBody).not.toBe(oldBody)
    expect(newBody).toBe(oldBody.replace(from, () => to))
    // the status filter and the pending-stub exclusion survive
    expect(newBody).toContain(`AND e.status NOT IN ('dismissed','backout','resigned','awol_permanent','deceased')`)
    expect(newBody).toContain(`AND pdt.key = 'security_license'\n          AND pr.pending_renewal_id IS NOT NULL`)
  })

  it('both functions keep their attributes (STABLE, search_path) and restate comments and grants', () => {
    for (const name of ['doc201_expired_counts_asof', 'doc201_expired_backlog_by_detachment']) {
      const stmt = functionStatement(NEW_MIGRATION, name)
      expect(stmt, name).toContain('\nLANGUAGE sql\nSTABLE\n')
      expect(stmt, name).toContain('\nSET search_path = public\nAS $$')
      expect(stmt, name).not.toContain('SECURITY DEFINER')
    }
    expect(functionStatement(NEW_MIGRATION, 'doc201_expired_counts_asof')).toContain('SECURITY INVOKER')
    for (const sig of ['doc201_expired_counts_asof(date, uuid)', 'doc201_expired_backlog_by_detachment(date, date)']) {
      expect(NEW_MIGRATION).toContain(`REVOKE ALL ON FUNCTION public.${sig} FROM PUBLIC, anon;`)
      expect(NEW_MIGRATION).toContain(`GRANT EXECUTE ON FUNCTION public.${sig} TO authenticated, service_role;`)
      expect(NEW_MIGRATION).toContain(`COMMENT ON FUNCTION public.${sig} IS`)
    }
  })

  it('the previous bodies in 20261104153000 carry the same attribute lines (so "unchanged" is a fact, not an assumption)', () => {
    for (const name of ['doc201_expired_counts_asof', 'doc201_expired_backlog_by_detachment']) {
      const header = (s: string) => s.slice(0, s.indexOf('AS $$'))
      expect(header(functionStatement(NEW_MIGRATION, name))).toBe(header(functionStatement(prev, name)))
    }
  })
})

describe('20261107140000 v_expiring_document_records: the old column list plus license_expiry_date LAST', () => {
  const viewStatement = (sql: string) => {
    const start = sql.search(/CREATE OR REPLACE VIEW public\.v_expiring_document_records( AS|\nWITH)/)
    expect(start, 'view statement not found').toBeGreaterThanOrEqual(0)
    const end = sql.indexOf(';\n', start)
    return sql.slice(start, end + 1)
  }
  const oldView = viewStatement(read('20260727140000_expiring_document_records_view.sql'))
  const newView = viewStatement(NEW_MIGRATION)

  it('equals the original definition + the reloption in the header + the appended column', () => {
    const withOption = oldView.replace(
      'CREATE OR REPLACE VIEW public.v_expiring_document_records AS',
      () => 'CREATE OR REPLACE VIEW public.v_expiring_document_records\nWITH (security_invoker = true) AS',
    )
    const withColumn = withOption.replace(
      `  dt.key                  AS document_type_key\nFROM`,
      () => `  dt.key                  AS document_type_key,\n  e.license_expiry_date\nFROM`,
    )
    expect(withColumn).not.toBe(withOption)
    expect(newView).toBe(withColumn)
  })

  it('appends the column LAST (CREATE OR REPLACE VIEW may only add columns at the end)', () => {
    const select = newView.slice(newView.indexOf('SELECT'), newView.indexOf('\nFROM'))
    expect(select.trimEnd().endsWith('e.license_expiry_date')).toBe(true)
    expect(occurrences(select, 'license_expiry_date')).toBe(1)
  })

  it('re-asserts security_invoker and the grants (nothing for anon, SELECT for authenticated and service_role)', () => {
    expect(newView).toContain('WITH (security_invoker = true)')
    expect(NEW_MIGRATION).toContain('REVOKE ALL ON public.v_expiring_document_records FROM PUBLIC, anon, authenticated;')
    expect(NEW_MIGRATION).toContain('GRANT SELECT ON public.v_expiring_document_records TO authenticated;')
    expect(NEW_MIGRATION).toContain('GRANT SELECT ON public.v_expiring_document_records TO service_role;')
  })
})

describe('20261107140000 doc201_manual_license_write and the header', () => {
  it('is a service-role-only SECURITY DEFINER writer with the sibling pins', () => {
    const stmt = functionStatement(NEW_MIGRATION, 'doc201_manual_license_write')
    for (const line of ['VOLATILE', 'SECURITY DEFINER', 'SET search_path = public', "SET lock_timeout = '10s'", "SET statement_timeout = '30s'"]) {
      expect(stmt, line).toContain(`\n${line}\n`)
    }
    expect(NEW_MIGRATION).toContain('REVOKE ALL ON FUNCTION public.doc201_manual_license_write(jsonb) FROM PUBLIC, anon, authenticated;')
    expect(NEW_MIGRATION).toContain('GRANT EXECUTE ON FUNCTION public.doc201_manual_license_write(jsonb) TO service_role;')
    expect(NEW_MIGRATION).toContain('COMMENT ON FUNCTION public.doc201_manual_license_write(jsonb) IS')
  })

  it('validates in the plan order: type, prev_license (object + nested key), target key, source_record FOR SHARE, employee lock, no-op, CAS, write', () => {
    const stmt = functionStatement(NEW_MIGRATION, 'doc201_manual_license_write')
    const order = [
      `RAISE EXCEPTION 'doc201_lesc_type_missing'`,
      `RAISE EXCEPTION 'doc201_prev_license_required'`,
      `RAISE EXCEPTION 'doc201_expiry_required'`,
      `RAISE EXCEPTION 'doc201_source_record_invalid'`,
      'FOR SHARE',
      `RAISE EXCEPTION 'doc201_record_changed'`,
      'FOR NO KEY UPDATE',
      `RAISE EXCEPTION 'doc201_employee_missing'`,
      `IF v_new IS NOT DISTINCT FROM v_cur THEN`,
      `RAISE EXCEPTION 'doc201_license_changed'`,
      'UPDATE public.employees SET license_expiry_date = v_new',
      `'manual_edit'`,
    ]
    let at = -1
    for (const marker of order) {
      const i = stmt.indexOf(marker, at + 1)
      expect(i, `${marker} missing or out of order`).toBeGreaterThan(at)
      at = i
    }
    expect(stmt).toContain(`OR NOT (p->'prev_license' ? 'expiry_date')`)
    expect(stmt).toContain(`greatest(clock_timestamp(), max(x.created_at) + interval '1 microsecond')`)
  })

  it('the header documents WHY, THE CHANGE, RELEASE and BACKOUT (with the frozen-snapshot note)', () => {
    const header = NEW_MIGRATION.slice(0, NEW_MIGRATION.indexOf('-- BEGIN doc201-followups-renewal'))
    for (const k of ['WHY.', 'THE CHANGE.', 'RELEASE:', 'BACKOUT:']) expect(header, k).toContain(k)
    expect(header).toContain('doc201_freeze_expired_history')
    expect(header).toContain('md5(prosrc)')
    expect(header).toContain('has_function_privilege')
  })
})

describe('20261107140000 A: the doc_counts arms stay byte-identical, only the LESC history arm reads the event issue date', () => {
  const prev = read('20261104153000_doc201_manual_edit_renewals.sql')
  const slice = (body: string, from: string, to: string) => {
    const a = body.indexOf(from)
    const b = body.indexOf(to, a)
    expect(a, `${from} not found`).toBeGreaterThanOrEqual(0)
    expect(b, `${to} not found`).toBeGreaterThan(a)
    return body.slice(a, b)
  }

  it('doc201_expired_counts_asof: the doc_counts CTE (all seven record types) equals the previous body character for character', () => {
    const oldBody = functionStatement(prev, 'doc201_expired_counts_asof')
    const newBody = functionStatement(NEW_MIGRATION, 'doc201_expired_counts_asof')
    expect(slice(newBody, 'doc_counts AS (', 'lesc_counts AS (')).toBe(slice(oldBody, 'doc_counts AS (', 'lesc_counts AS ('))
  })

  it('doc201_expired_backlog_by_detachment: the doc_counts CTE equals the previous body character for character', () => {
    const oldBody = functionStatement(prev, 'doc201_expired_backlog_by_detachment')
    const newBody = functionStatement(NEW_MIGRATION, 'doc201_expired_backlog_by_detachment')
    expect(slice(newBody, 'doc_counts AS (', 'lesc_counts AS (')).toBe(slice(oldBody, 'doc_counts AS (', 'lesc_counts AS ('))
  })

  it('the event issue date is read per event, with no record lookup, in exactly one place per function', () => {
    for (const name of ['doc201_expired_counts_asof', 'doc201_expired_backlog_by_detachment']) {
      const body = functionStatement(NEW_MIGRATION, name)
      expect(occurrences(body, 'new_issue_date'), name).toBe(1)
      expect(body, name).toContain('COALESCE(ev.new_issue_date,')
      expect(slice(body, 'lesc_counts AS (', 'GROUP BY'), name).not.toMatch(/employee_document_records r\b/)
    }
  })

  it("both function comments say the event's own issue date is preferred", () => {
    for (const sig of ['doc201_expired_counts_asof(date, uuid)', 'doc201_expired_backlog_by_detachment(date, date)']) {
      const m = new RegExp(`COMMENT ON FUNCTION public\\.${sig.replace(/[()]/g, '\\$&')} IS([\\s\\S]*?);\\n`).exec(NEW_MIGRATION)
      expect(m, sig).not.toBeNull()
      expect(m![1], sig).toContain('new_issue_date')
      expect(m![1], sig).toContain('inferred')
    }
  })
})

describe('20261107140000 A: the new_issue_date column and its CHECK', () => {
  it('adds a nullable, default-less date column and the named CHECK before any function', () => {
    const addColumn = 'ALTER TABLE public.employee_document_events ADD COLUMN IF NOT EXISTS new_issue_date date;'
    expect(occurrences(NEW_MIGRATION, addColumn)).toBe(1)
    expect(NEW_MIGRATION).toContain('ADD CONSTRAINT employee_document_events_issue_before_expiry')
    expect(NEW_MIGRATION).toContain('CHECK (new_issue_date IS NULL OR new_expiry IS NULL OR new_issue_date < new_expiry);')
    expect(NEW_MIGRATION).toContain('COMMENT ON COLUMN public.employee_document_events.new_issue_date IS')
    expect(NEW_MIGRATION.indexOf(addColumn)).toBeLessThan(NEW_MIGRATION.indexOf('CREATE OR REPLACE FUNCTION'))
    // no backfill (the provenance of existing history is unknowable) and no explicit column grants to restate
    expect(NEW_MIGRATION).not.toMatch(/UPDATE public\.employee_document_events/)
    expect(NEW_MIGRATION).not.toMatch(/GRANT [A-Z, ]+\(new_issue_date\)/)
  })
})

describe('20261107140000 A: doc201_manual_record_write = the 20261105140000 body plus marked event-issue-date blocks', () => {
  const HEADER = 'doc201_manual_record_write'
  const oldStmt = functionStatement(read('20261105140000_doc201_manual_license_sync.sql'), HEADER)
  const newStmt = functionStatement(NEW_MIGRATION, HEADER)

  // The two event INSERTs gain a column, so stripping alone cannot reproduce them: each block is replaced by the OLD statement it stands
  // for (declaration: nothing). Order of appearance: DECLARE, the record-event loop, the licence-sync event.
  const OLD_LOOP_INSERT = [
    '    INSERT INTO public.employee_document_events',
    '      (batch_id, submission_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at)',
    '    VALUES',
    "      (NULL, NULL, (v_ev->>'emp')::uuid, (v_ev->>'typ')::uuid, 'manual_edit',",
    "       (v_ev->>'old')::date, (v_ev->>'new')::date, v_stamp);",
  ].join('\n')
  const OLD_SYNC_INSERT = [
    '      INSERT INTO public.employee_document_events',
    '        (batch_id, submission_id, employee_id, document_type_id, kind, old_expiry, new_expiry, created_at)',
    '      VALUES',
    "        (NULL, NULL, v_a_emp, v_lesc_id, 'manual_edit', v_cur_lic, v_a_exp, v_stamp);",
  ].join('\n')
  const BACK = { [ISSUE]: ['', OLD_LOOP_INSERT, OLD_SYNC_INSERT] }

  it('has exactly three event-issue-date blocks (declaration, record-event INSERT, licence-sync INSERT), the old body has none', () => {
    expect(stripBlocks(newStmt, [ISSUE], BACK).blocks).toBe(3)
    expect(stripBlocks(oldStmt, [ISSUE]).blocks).toBe(0)
  })

  it('equals the 20261105140000 body once the blocks are removed and the two old INSERTs are put back (licence-sync blocks untouched)', () => {
    expect(stripBlocks(newStmt, [ISSUE], BACK).text).toBe(oldStmt)
  })

  it('does not equal it without the old INSERTs put back (the substitutions are load-bearing)', () => {
    expect(stripBlocks(newStmt, [ISSUE], { [ISSUE]: ['', '', ''] }).text).not.toBe(oldStmt)
  })

  it('derives the issue date from the form intent only: key present, row issue date non-NULL and different from issue_date_original', () => {
    const decl = newStmt.slice(newStmt.indexOf(ISSUE_BEGIN), newStmt.indexOf(ISSUE_END))
    expect(decl).toContain(`v_op IN ('insert', 'update')`)
    expect(decl).toContain(`p ? 'issue_date_original'`)
    expect(decl).toContain(`(v_row->>'issue_date') IS NOT NULL`)
    expect(decl).toContain(`(v_row->>'issue_date')::date IS DISTINCT FROM (p->>'issue_date_original')::date`)
  })

  it('adds no row read and no lock: the blocks hold no SELECT / FROM / FOR clause', () => {
    let rest = newStmt
    for (let i = 0; i < 3; i++) {
      const a = rest.indexOf(ISSUE_BEGIN)
      const b = rest.indexOf(ISSUE_END, a)
      // code only: comment lines out, and the NULL-safe comparison operator (IS DISTINCT FROM) is not a table read
      const block = rest
        .slice(a, b)
        .split('\n')
        .filter((l) => !l.trim().startsWith('--'))
        .join('\n')
        .replace(/DISTINCT FROM/g, '')
      expect(block, `block ${i}`).not.toMatch(/\bSELECT\b|\bFROM\b|FOR (SHARE|UPDATE|NO KEY UPDATE|KEY SHARE)|\bLOCK\b/)
      rest = rest.slice(b + ISSUE_END.length)
    }
  })

  it('writes the issue date only on the after-side event and the single licence-sync event, only when before that expiry', () => {
    expect(newStmt).toContain(`CASE WHEN v_new_issue < (v_ev->>'new')::date THEN v_new_issue END, v_stamp);`)
    expect(newStmt).toContain(`CASE WHEN v_new_issue < v_a_exp THEN v_new_issue END, v_stamp);`)
    expect(occurrences(newStmt, 'new_issue_date')).toBe(2)
  })

  it('carries every attribute of the old function', () => {
    for (const line of ['VOLATILE', 'SECURITY DEFINER', 'SET search_path = public', "SET lock_timeout = '10s'", "SET statement_timeout = '30s'"]) {
      expect(newStmt, line).toContain(`\n${line}\n`)
    }
    const header = (s: string) => s.slice(0, s.indexOf('AS $$'))
    expect(header(newStmt)).toBe(header(oldStmt))
  })

  it('keeps the service-role-only grants and a comment that keeps the sync rule and adds the issue-date rule', () => {
    expect(NEW_MIGRATION).toContain('REVOKE ALL ON FUNCTION public.doc201_manual_record_write(jsonb) FROM PUBLIC, anon, authenticated;')
    expect(NEW_MIGRATION).toContain('GRANT EXECUTE ON FUNCTION public.doc201_manual_record_write(jsonb) TO service_role;')
    const comment = /COMMENT ON FUNCTION public\.doc201_manual_record_write\(jsonb\) IS([\s\S]*?);\n/.exec(NEW_MIGRATION)
    expect(comment, 'COMMENT not found').not.toBeNull()
    for (const k of ['Marker guard (20261104180000)', 'Licence sync (20261105140000)', 'doc201_lesc_type_change', 'issue_date_original', 'new_issue_date']) {
      expect(comment![1], k).toContain(k)
    }
  })

  it('the arm-script payload markers wrap exactly the writer statement, comment and grants', () => {
    const payload = /-- BEGIN doc201-followups-record-writer\n([\s\S]*?)\n-- END doc201-followups-record-writer/.exec(NEW_MIGRATION)
    expect(payload, 'payload markers not found').not.toBeNull()
    expect(payload![1].startsWith('CREATE OR REPLACE FUNCTION public.doc201_manual_record_write(')).toBe(true)
    expect(payload![1].trimEnd().endsWith('TO service_role;')).toBe(true)
  })

  it('the migration header documents the issue-date rule, the replaced md5 and the backout order', () => {
    const header = NEW_MIGRATION.slice(0, NEW_MIGRATION.indexOf('-- ---------------------------------------------------------------------------'))
    for (const k of ['new_issue_date', 'issue_date_original', 'pg_attribute.attacl', 'doc201_manual_record_write', 'DROP COLUMN new_issue_date']) {
      expect(header, k).toContain(k)
    }
  })
})
