// lib/doc201/__tests__/manual-edit-renewals-body-parity.test.ts
//
// Migration 20261104153000 re-creates two long SQL functions: asof gets ONE predicate (hand renewals count like
// 'renewed' ones); the backlog also swaps its latest-event logic for asof's per-event EXISTS (R1-B1, four enumerated edits). A re-typed body silently drops whatever the live function had accumulated (the 20260825 trap),
// so this test extracts each function body from the old and the new migration and asserts
//   newBody === oldBody with exactly the enumerated replacements applied.
// Anything else that drifted (a filter, a join, a grant-relevant attribute line) fails here.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const MIGRATIONS = join(process.cwd(), 'supabase/migrations')
const read = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8')

/** The whole `CREATE OR REPLACE FUNCTION <name>(` ... `$$;` statement, header included, so the signature,
 *  LANGUAGE / STABLE / SECURITY / SET lines are compared too. */
function functionStatement(sql: string, name: string): string {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`)
  expect(start, `CREATE OR REPLACE FUNCTION public.${name} not found`).toBeGreaterThanOrEqual(0)
  const end = sql.indexOf('\n$$;', start)
  expect(end, `end of ${name} body not found`).toBeGreaterThan(start)
  return sql.slice(start, end + '\n$$;'.length)
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

/** The hand-renewal arm: an expired doc whose expiry a person moved into the future, by the edit's Manila day. */
const MANUAL_ARM = (indent: string) =>
  `(ev.kind = 'manual_edit'\n` +
  `${indent}AND ev.old_expiry < (ev.created_at AT TIME ZONE 'Asia/Manila')::date\n` +
  `${indent}AND ev.new_expiry >= (ev.created_at AT TIME ZONE 'Asia/Manila')::date)`

const NEW_MIGRATION = read('20261104153000_doc201_manual_edit_renewals.sql')

describe('20261104153000 hand renewals: bodies differ from the previous definition by exactly one predicate', () => {
  it('doc201_expired_counts_asof: only the kind predicate changed', () => {
    const oldBody = functionStatement(read('20261015120000_doc201_expired_history_snapshots.sql'), 'doc201_expired_counts_asof')
    const newBody = functionStatement(NEW_MIGRATION, 'doc201_expired_counts_asof')

    const oldPredicate = `            AND ev.kind = 'renewed'\n`
    const newPredicate = `            AND (ev.kind = 'renewed' OR ${MANUAL_ARM('                 ')})\n`
    expect(occurrences(oldBody, oldPredicate)).toBe(1)
    expect(newBody).not.toBe(oldBody)
    expect(newBody).toBe(oldBody.replace(oldPredicate, () => newPredicate))
  })

  it('doc201_expired_backlog_by_detachment: exactly the four enumerated replacements (latest-only logic -> per-event EXISTS)', () => {
    const oldBody = functionStatement(read('20260825090000_doc201_backlog_by_detachment.sql'), 'doc201_expired_backlog_by_detachment')
    const newBody = functionStatement(NEW_MIGRATION, 'doc201_expired_backlog_by_detachment')

    // [old text, new text]: each old text must occur exactly once in the old body, so nothing else can drift.
    const replacements: Array<[string, string]> = [
      // 1. recs carries the validity instead of the record-based inferred issue
      [
        `           (r.expiry_date - make_interval(months => dt.default_validity_months))::date AS inferred_issue\n`,
        `           dt.default_validity_months\n`,
      ],
      // 2. the latest-event CTE goes away
      [
        `  latest_renewed AS (
    SELECT DISTINCT ON (ev.employee_id, ev.document_type_id)
           ev.employee_id, ev.document_type_id, ev.old_expiry
    FROM public.employee_document_events ev
    WHERE ev.kind = 'renewed' AND ev.old_expiry IS NOT NULL
    ORDER BY ev.employee_id, ev.document_type_id, ev.created_at DESC, ev.id DESC
  ),
`,
        '',
      ],
      // 3. ...and so does its join
      [
        `    LEFT JOIN latest_renewed lr
      ON lr.employee_id = r.employee_id AND lr.document_type_id = r.document_type_id
`,
        '',
      ],
      // 4. the reconstruction arm is asof's per-event EXISTS (any renewal, the EVENT's inferred issue)
      [
        `       OR (c.cutoff < p_today AND r.inferred_issue >= c.cutoff AND lr.old_expiry < c.cutoff)\n`,
        `       OR (c.cutoff < p_today AND EXISTS (
         SELECT 1
         FROM public.employee_document_events ev
         WHERE ev.employee_id = r.employee_id
           AND ev.document_type_id = r.document_type_id
           AND ev.old_expiry IS NOT NULL
           AND (ev.kind = 'renewed' OR ${MANUAL_ARM('                ')})
           AND ev.old_expiry < c.cutoff
           AND ev.new_expiry IS NOT NULL
           AND (ev.new_expiry - make_interval(months => r.default_validity_months))::date >= c.cutoff
       ))\n`,
      ],
    ]
    let expected = oldBody
    for (const [from, to] of replacements) {
      expect(occurrences(oldBody, from), `old body must contain exactly once: ${from.slice(0, 50)}`).toBe(1)
      expected = expected.replace(from, () => to)
    }
    expect(newBody).not.toBe(oldBody)
    expect(newBody).toBe(expected)
    // the retired pieces really are gone
    expect(newBody).not.toContain('latest_renewed')
    expect(newBody).not.toContain('inferred_issue')
    expect(newBody).toContain('c.cutoff < p_today')
  })

  it('restates the grants and comments for both functions', () => {
    for (const sig of ['doc201_expired_counts_asof(date, uuid)', 'doc201_expired_backlog_by_detachment(date, date)']) {
      expect(NEW_MIGRATION).toContain(`REVOKE ALL ON FUNCTION public.${sig} FROM PUBLIC, anon;`)
      expect(NEW_MIGRATION).toContain(`GRANT EXECUTE ON FUNCTION public.${sig} TO authenticated, service_role;`)
      expect(NEW_MIGRATION).toContain(`COMMENT ON FUNCTION public.${sig} IS`)
    }
  })
})
