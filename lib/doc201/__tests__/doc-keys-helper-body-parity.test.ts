// lib/doc201/__tests__/doc-keys-helper-body-parity.test.ts
//
// Migration 20270227090000 adds public.doc201_doc_keys() (the one SQL copy of lib/doc201/expiry.ts DOC201_DOC_KEYS) and re-creates the
// eight doc201 functions that spelled the seven keys by hand so they read dt.key = ANY (public.doc201_doc_keys()). A re-typed body silently drops whatever
// the live function accumulated (the 20260825 trap), so each new body must equal the CURRENT one with exactly the enumerated replacement(s). These are
// source-text tests: each names the operational failure it guards.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { DOC201_DOC_KEYS } from '../expiry'

const MIGRATIONS = join(process.cwd(), 'supabase/migrations')
const read = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8')
const ALL = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()

const NEW_NAME = '20270227090000_doc201_doc_keys_helper.sql'
const NEW_MIGRATION = read(NEW_NAME)
const TRAINING_NAME = '20270228090000_doc201_training_certificate.sql'

const OLD_LIST =
  "dt.key IN ('neuro_psych','drug_test','nbi_clearance','barangay_clearance','police_clearance','medical_cert','chest_xray')"
const NEW_LIST = 'dt.key = ANY (public.doc201_doc_keys())'
const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1

type Def = { name: string; file: string; text: string }

/** Every `CREATE [OR REPLACE] FUNCTION [public.]<name>(` ... `$tag$;` statement of one migration (header, attribute lines and body), and every DROP FUNCTION name. */
function functionEvents(file: string): ({ kind: 'create' } & Def | { kind: 'drop'; name: string; at: number })[] {
  const sql = read(file)
  const events: ({ kind: 'create' } & Def | { kind: 'drop'; name: string; at: number })[] = []
  const create = /CREATE(?:\s+OR\s+REPLACE)?\s+FUNCTION\s+(?:public\.)?"?([a-z_0-9]+)"?\s*\(/gi
  for (let m = create.exec(sql); m; m = create.exec(sql)) {
    const rest = sql.slice(m.index)
    const as = /\bAS\s+(\$[A-Za-z_0-9]*\$)/i.exec(rest)
    if (!as) continue
    const bodyStart = as.index + as[0].length
    const end = rest.indexOf(as[1], bodyStart)
    if (end < 0) continue
    const stop = end + as[1].length
    events.push({ kind: 'create', name: m[1].toLowerCase(), file, text: rest.slice(0, stop + (rest[stop] === ';' ? 1 : 0)) })
    create.lastIndex = m.index + stop
  }
  const drop = /DROP\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?(?:public\.)?"?([a-z_0-9]+)"?\s*\(/gi
  for (let m = drop.exec(sql); m; m = drop.exec(sql)) events.push({ kind: 'drop', name: m[1].toLowerCase(), at: m.index })
  return events
}

/** The LATEST definition of every function, replaying the given migrations in order (a later DROP FUNCTION removes it; overloads share a name). */
function latestDefinitions(files: string[]): Map<string, Def> {
  const latest = new Map<string, Def>()
  for (const file of files) {
    const sql = read(file)
    const events = functionEvents(file)
      .map((e) => ({ e, at: e.kind === 'create' ? sql.indexOf(e.text) : e.at }))
      .sort((a, b) => a.at - b.at)
    for (const { e } of events) {
      if (e.kind === 'create') latest.set(e.name, { name: e.name, file, text: e.text })
      else latest.delete(e.name)
    }
  }
  return latest
}

/** The statement for one function in one migration (the last one when it appears twice). */
function statement(file: string, name: string): string {
  const defs = functionEvents(file).filter((e) => e.kind === 'create' && e.name === name) as ({ kind: 'create' } & Def)[]
  expect(defs.length, `${name} not created in ${file}`).toBeGreaterThan(0)
  return defs.at(-1)!.text
}

// A hand-spelled copy of the key list, in any wrapper (IN (...), ARRAY[...]), with any spacing or ::text casts. It matches the original SEVEN keys
// (a prefix of today's list), so a stale seven-key copy and any longer copy are both caught.
const KEY = (k: string) => `'${k}'(?:::text)?`
const HAND_SPELLED = new RegExp(DOC201_DOC_KEYS.slice(0, 7).map(KEY).join('\\s*,\\s*'), 'i')

/** Latest bodies that still spell the seven keys by hand, as "function (file)"; doc201_doc_keys itself is the one allowed copy. */
function handSpelled(files: string[]): string[] {
  return [...latestDefinitions(files).values()]
    .filter((d) => d.name !== 'doc201_doc_keys' && HAND_SPELLED.test(d.text))
    .map((d) => `${d.name} (${d.file})`)
    .sort()
}

/** [function, the migration holding its CURRENT body, key lists in it, signature for the privilege lines, privilege lines]. */
const SESSION_GRANT = (sig: string) => [
  `REVOKE ALL ON FUNCTION ${sig} FROM PUBLIC, anon;`,
  `GRANT EXECUTE ON FUNCTION ${sig} TO authenticated, service_role;`,
]
const CASES = [
  { name: 'doc201_due_by_month', prev: '20260805150500_medical_department_due_by_month.sql', lists: 1, grants: SESSION_GRANT('public.doc201_due_by_month(date, int)') },
  { name: 'doc201_expired_backlog_by_detachment', prev: '20261108140200_doc201_expired_counts_issue_date.sql', lists: 1, grants: SESSION_GRANT('public.doc201_expired_backlog_by_detachment(date, date)') },
  { name: 'doc201_expired_by_detachment', prev: '20270226090000_doc201_expired_by_detachment_expiring_only_rows.sql', lists: 2, grants: SESSION_GRANT('public.doc201_expired_by_detachment(date)') },
  { name: 'doc201_expired_counts_asof', prev: '20261108140200_doc201_expired_counts_issue_date.sql', lists: 1, grants: SESSION_GRANT('public.doc201_expired_counts_asof(date, uuid)') },
  { name: 'doc201_expired_history', prev: '20261015120000_doc201_expired_history_snapshots.sql', lists: 1, grants: SESSION_GRANT('public.doc201_expired_history(date, date, uuid)') },
  { name: 'doc201_expired_history_by_detachment', prev: '20261015120000_doc201_expired_history_snapshots.sql', lists: 1, grants: SESSION_GRANT('public.doc201_expired_history_by_detachment(date, date)') },
  {
    name: 'doc201_expired_items_asof',
    prev: '20261220100000_doc201_month_end_list.sql',
    lists: 1,
    grants: [
      'REVOKE ALL ON FUNCTION public.doc201_expired_items_asof(date, uuid) FROM PUBLIC, anon, authenticated;',
      'GRANT EXECUTE ON FUNCTION public.doc201_expired_items_asof(date, uuid) TO service_role;',
    ],
  },
  { name: 'doc201_severe_by_guard', prev: '20260805120000_doc201_medical_docs.sql', lists: 1, grants: SESSION_GRANT('public.doc201_severe_by_guard(date, int)') },
]

describe('20270227090000: the eight functions read the key list from doc201_doc_keys()', () => {
  for (const c of CASES) {
    it(`${c.name}: new === current body with exactly ${c.lists} IN-list -> ANY(helper) replacement${c.lists > 1 ? 's' : ''}`, () => {
      // Catches: a re-typed body that silently drops live behaviour (the 20260825 trap), or a body started from a superseded definition.
      const oldBody = statement(c.prev, c.name)
      const newBody = statement(NEW_NAME, c.name)
      expect(occurrences(oldBody, OLD_LIST), 'the old key list occurs this many times in the current body').toBe(c.lists)
      expect(occurrences(newBody, OLD_LIST), 'no hand-spelled list is left').toBe(0)
      expect(occurrences(newBody, NEW_LIST)).toBe(c.lists)
      const expected = oldBody.split(OLD_LIST).join(NEW_LIST)
      expect(newBody).toBe(expected)
    })

    it(`${c.name}: ${c.prev} is the latest definition before the new migration`, () => {
      // Catches: restating a body that a later migration already changed (the new file would revert that change).
      const before = latestDefinitions(ALL.filter((f) => f < NEW_NAME))
      expect(before.get(c.name)?.file).toBe(c.prev)
    })

    it(`${c.name}: the explicit REVOKE / GRANT lines are restated, and a COMMENT carried`, () => {
      // Catches: a replaced function whose ACL or COMMENT quietly differs from the one it replaced.
      for (const line of c.grants) expect(NEW_MIGRATION, line).toContain(line)
      const prevSql = read(c.prev)
      const sig = /^REVOKE ALL ON FUNCTION (public\.[a-z_0-9]+\([^)]*\))/.exec(c.grants[0])![1]
      const comment = new RegExp(`COMMENT ON FUNCTION ${sig.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} IS[\\s\\S]*?;\\n`).exec(prevSql)
      if (comment) expect(NEW_MIGRATION).toContain(comment[0])
    })
  }

  it('the first helper (PR 1): IMMUTABLE, search_path pinned, EXECUTE for authenticated + service_role only', () => {
    // Catches: a VOLATILE/STABLE helper (the planner stops folding it to a constant), or one callable by anon / PUBLIC.
    const helper = statement(NEW_NAME, 'doc201_doc_keys')
    expect(helper).toContain('RETURNS text[]\nLANGUAGE sql\nIMMUTABLE\nSET search_path = \'\'')
    expect(NEW_MIGRATION).toContain('REVOKE ALL ON FUNCTION public.doc201_doc_keys() FROM PUBLIC, anon;')
    expect(NEW_MIGRATION).toContain('GRANT EXECUTE ON FUNCTION public.doc201_doc_keys() TO authenticated, service_role;')
    expect(NEW_MIGRATION).toMatch(/COMMENT ON FUNCTION public\.doc201_doc_keys\(\) IS[^;]*DOC201_DOC_KEYS/)
  })

  it('the LATEST doc201_doc_keys() lists DOC201_DOC_KEYS in order (eight keys, training_sbr last)', () => {
    // Catches: the SQL list and the TypeScript list drifting apart (a key added to one only: the RPC totals then disagree with the grids).
    const helper = latestDefinitions(ALL).get('doc201_doc_keys')!.text
    const literal = /ARRAY\[([^\]]*)\]/.exec(helper)
    expect(literal, 'ARRAY[...] literal in doc201_doc_keys()').not.toBeNull()
    const keys = [...literal![1].matchAll(/'([a-z_0-9]+)'/g)].map((m) => m[1])
    expect(keys).toEqual([...DOC201_DOC_KEYS])
    expect(keys).toHaveLength(8)
    expect(keys.at(-1)).toBe('training_sbr')
    expect(latestDefinitions(ALL).get('doc201_doc_keys')!.file).toBe(TRAINING_NAME)
  })

  it('the training-certificate migration restates the helper\'s IMMUTABLE / search_path / grants and flips the type with the 60/30/7 reminders', () => {
    // Catches: CREATE OR REPLACE dropping IMMUTABLE or the pinned search_path (h33), re-opening EXECUTE to anon (h28), or the type left optional so
    // the reminders / Missing tab never see the certificate.
    const sql = read(TRAINING_NAME)
    expect(statement(TRAINING_NAME, 'doc201_doc_keys')).toContain('RETURNS text[]\nLANGUAGE sql\nIMMUTABLE\nSET search_path = \'\'')
    expect(sql).toContain('REVOKE ALL ON FUNCTION public.doc201_doc_keys() FROM PUBLIC, anon;')
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION public.doc201_doc_keys() TO authenticated, service_role;')
    expect(sql).toMatch(/COMMENT ON FUNCTION public\.doc201_doc_keys\(\) IS[^;]*DOC201_DOC_KEYS/)
    expect(sql).toContain("label           = 'License Training Certificate'")
    expect(sql).toContain('requires_expiry = true')
    expect(sql).toContain('is_required     = true')
    // Catches: a type retired in the Document Types manager staying inactive after promotion, so the Missing tab (active types only) omits it.
    expect(sql).toContain('is_active       = true')
    expect(sql).toContain("reminder_days   = '{60,30,7}'")
    expect(sql).toContain("WHERE key = 'training_sbr'")
  })
})

describe('no latest function body spells the seven keys by hand', () => {
  it('after every migration, only doc201_doc_keys() holds the list', () => {
    // Catches: a migration sorted after 20270227090000 that re-creates one of these functions from an older body with the old IN list (e.g. an open PR
    // written before this one): it would merge green and silently drop the next key added to the helper from that report.
    expect(handSpelled(ALL)).toEqual([])
  })

  it('positive control: without the new migration the scan names the eight functions', () => {
    // Catches: a scan that finds nothing because the parser or the pattern broke (the test above would then pass for the wrong reason).
    const without = ALL.filter((f) => f !== NEW_NAME)
    expect(handSpelled(without).map((s) => s.split(' ')[0])).toEqual(CASES.map((c) => c.name))
  })
})
