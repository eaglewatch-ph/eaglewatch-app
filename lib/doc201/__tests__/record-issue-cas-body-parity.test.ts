// lib/doc201/__tests__/record-issue-cas-body-parity.test.ts
//
// Migration 20261108140100 re-creates doc201_manual_record_write (latest body: 20261107140000). A re-typed body silently drops whatever
// the live function had accumulated (the 20260825 trap), so this asserts new === old with the "doc201-issue-cas" blocks stripped, and
// that the attributes, grants and the earlier COMMENT text were carried.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const read = (name: string) => readFileSync(join(process.cwd(), 'supabase/migrations', name), 'utf8')
const OLD = read('20261107140000_doc201_license_followups.sql')
const NEW = read('20261108140100_doc201_record_write_issue_cas.sql')

const HEADER = 'CREATE OR REPLACE FUNCTION public.doc201_manual_record_write('
function statement(sql: string): string {
  const start = sql.indexOf(HEADER)
  expect(start).toBeGreaterThanOrEqual(0)
  const end = sql.indexOf('\n$$;', start)
  expect(end).toBeGreaterThan(start)
  return sql.slice(start, end + '\n$$;'.length)
}

function stripBlocks(sql: string, name: string): string {
  const out: string[] = []
  let inside = false
  for (const line of sql.split('\n')) {
    if (line.trim() === `-- BEGIN ${name}`) { expect(inside).toBe(false); inside = true; continue }
    if (line.trim() === `-- END ${name}`) { expect(inside).toBe(true); inside = false; continue }
    if (!inside) out.push(line)
  }
  expect(inside).toBe(false)
  return out.join('\n')
}

describe('20261108140100: doc201_manual_record_write = the 20261107140000 body plus the marked issue-cas blocks', () => {
  it('the body is identical once the two marked blocks are stripped', () => {
    expect(stripBlocks(statement(NEW), 'doc201-issue-cas')).toBe(statement(OLD))
  })

  it('there are exactly two marked blocks: the DECLARE pair and the one UPDATE predicate', () => {
    const body = statement(NEW)
    expect(body.split('-- BEGIN doc201-issue-cas').length - 1).toBe(2)
    expect(body).toContain("v_cas_issue boolean := v_prev ? 'issue_date';")
    expect(body).toContain('AND (NOT v_cas_issue OR r.issue_date IS NOT DISTINCT FROM v_b_issue)')
  })

  it('carries every attribute and the service_role-only grants', () => {
    const body = statement(NEW)
    for (const a of ['VOLATILE', 'SECURITY DEFINER', 'SET search_path = public', "SET lock_timeout = '10s'", "SET statement_timeout = '30s'"]) {
      expect(body).toContain(a)
    }
    expect(NEW).toContain('REVOKE ALL ON FUNCTION public.doc201_manual_record_write(jsonb) FROM PUBLIC, anon, authenticated;')
    expect(NEW).toContain('GRANT EXECUTE ON FUNCTION public.doc201_manual_record_write(jsonb) TO service_role;')
  })

  it('the COMMENT keeps the earlier text and adds the new CAS', () => {
    const grab = (sql: string) => /COMMENT ON FUNCTION public\.doc201_manual_record_write\(jsonb\) IS([\s\S]*?);\n/.exec(sql)![1]
    const flat = (t: string) => t.replace(/'\s*\n\s*'/g, '').replace(/''/g, "'")
    // the old text, minus its closing quote, with the one enumerated edit (prev gains issue_date?) and the appended sentence
    const oldText = flat(grab(OLD)).replace('document_type_id, expiry_date}', 'document_type_id, expiry_date, issue_date?}').replace(/'$/, '')
    expect(flat(grab(NEW))).toContain(oldText)
    expect(grab(NEW)).toContain('Issue-date CAS (20261108140100)')
  })
})
