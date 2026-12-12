// lib/doc201/__tests__/license-sync-body-parity.test.ts
//
// Migration 20261105140000 re-creates doc201_manual_record_write (latest body: 20261104180000). A re-typed body silently drops
// whatever the live function had (the 20260825 trap), so the new body must equal the old one once
//   1. every block between the lines `-- BEGIN doc201-license-sync` / `-- END doc201-license-sync` is removed (the DECLARE
//      additions, the type resolution + type-change guard, the licence sync), and
//   2. the EXPLICIT allowlist below is applied: the two RETURN statements that gain `license_synced` (existing lines change, so
//      pure stripping cannot pass).
// Any other drift fails.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'

const MIGRATIONS = join(process.cwd(), 'supabase/migrations')
const read = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8')

const NEW_MIGRATION = read('20261105140000_doc201_manual_license_sync.sql')
const OLD_MIGRATION = read('20261104180000_doc201_renewal_field_and_type_guard.sql')

const HEADER = 'public.doc201_manual_record_write('

/** The whole `CREATE OR REPLACE FUNCTION <header>` ... `$$;` statement, attribute lines included. */
function functionStatement(sql: string, header: string): string {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION ${header}`)
  expect(start, `CREATE OR REPLACE FUNCTION ${header} not found`).toBeGreaterThanOrEqual(0)
  const end = sql.indexOf('\n$$;', start)
  expect(end, `end of ${header} not found`).toBeGreaterThan(start)
  return sql.slice(start, end + '\n$$;'.length)
}

const BEGIN = '-- BEGIN doc201-license-sync'
const END = '-- END doc201-license-sync'

/** Drop every marked block, marker lines included. Markers must pair up and never nest. */
function stripBlocks(stmt: string): { text: string; blocks: number } {
  const out: string[] = []
  let inBlock = false
  let blocks = 0
  for (const line of stmt.split('\n')) {
    const t = line.trim()
    if (t === BEGIN) {
      expect(inBlock, 'nested BEGIN marker').toBe(false)
      inBlock = true
      blocks++
    } else if (t === END) {
      expect(inBlock, 'END marker without BEGIN').toBe(true)
      inBlock = false
    } else if (!inBlock) {
      out.push(line)
    }
  }
  expect(inBlock, 'unterminated marked block').toBe(false)
  return { text: out.join('\n'), blocks }
}

const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1

describe('20261105140000 doc201_manual_record_write: the old body plus marked blocks and two RETURN substitutions', () => {
  const oldStmt = functionStatement(OLD_MIGRATION, HEADER)
  const newStmt = functionStatement(NEW_MIGRATION, HEADER)

  // [text in the stripped NEW body, text in the OLD body]; each must occur exactly once in the stripped new body, so nothing else
  // can drift. These are the only lines of the old body that change.
  const allowlist: Array<[string, string]> = [
    // delete: the RETURN gains license_synced
    [
      `      'events', v_events, 'license_synced', v_lic_synced);\n  END IF;\n  RETURN jsonb_build_object(`,
      `      'events', v_events);\n  END IF;\n  RETURN jsonb_build_object(`,
    ],
    // insert / update: the final RETURN gains license_synced
    [`    'events', v_events, 'license_synced', v_lic_synced);\nEND;`, `    'events', v_events);\nEND;`],
  ]

  it('has the marked blocks (DECLARE additions, type resolution + guard, licence sync)', () => {
    expect(stripBlocks(newStmt).blocks).toBe(3)
    expect(stripBlocks(oldStmt).blocks).toBe(0)
  })

  it('equals the old body once the marked blocks are stripped and the enumerated RETURN substitutions are reverted', () => {
    let text = stripBlocks(newStmt).text
    for (const [fromNew, toOld] of allowlist) {
      expect(occurrences(text, fromNew), `allowlisted text not unique in the new body: ${fromNew}`).toBe(1)
      text = text.replace(fromNew, () => toOld)
    }
    expect(text).toBe(oldStmt)
  })

  it('the stripped body WITHOUT the allowlist differs (the allowlist is load-bearing)', () => {
    expect(stripBlocks(newStmt).text).not.toBe(oldStmt)
  })

  it('carries every attribute of the old function', () => {
    for (const line of ['VOLATILE', 'SECURITY DEFINER', 'SET search_path = public', "SET lock_timeout = '10s'", "SET statement_timeout = '30s'"]) {
      expect(newStmt, line).toContain(`\n${line}\n`)
    }
  })

  it('keeps the service-role-only grants and a comment that describes the sync rule', () => {
    expect(NEW_MIGRATION).toContain('REVOKE ALL ON FUNCTION public.doc201_manual_record_write(jsonb) FROM PUBLIC, anon, authenticated;')
    expect(NEW_MIGRATION).toContain('GRANT EXECUTE ON FUNCTION public.doc201_manual_record_write(jsonb) TO service_role;')
    const comment = /COMMENT ON FUNCTION public\.doc201_manual_record_write\(jsonb\) IS([\s\S]*?);\n/.exec(NEW_MIGRATION)
    expect(comment, 'COMMENT not found').not.toBeNull()
    expect(comment![1]).toContain('Marker guard (20261104180000)')
    expect(comment![1]).toContain('Licence sync (20261105140000)')
    expect(comment![1]).toContain('doc201_license_changed')
    expect(comment![1]).toContain('doc201_lesc_type_change')
  })

  it('the arm script payload markers wrap exactly the writer statement, comment and grants', () => {
    const payload = /-- BEGIN doc201-license-writer\n([\s\S]*?)\n-- END doc201-license-writer/.exec(NEW_MIGRATION)
    expect(payload, 'payload markers not found').not.toBeNull()
    expect(payload![1].startsWith('CREATE OR REPLACE FUNCTION public.doc201_manual_record_write(')).toBe(true)
    expect(payload![1].trimEnd().endsWith('TO service_role;')).toBe(true)
  })

  it('the header documents the known asymmetry, the pending stub and the lock-order caveat', () => {
    const header = NEW_MIGRATION.slice(0, NEW_MIGRATION.indexOf('-- BEGIN doc201-license-writer'))
    expect(header).toContain('KNOWN ASYMMETRY')
    expect(header).toContain('PENDING STUB')
    expect(header).toContain("depends on the CURRENT callers' payload shapes")
    for (const k of ['WHY.', 'THE CHANGE.', 'RELEASE:', 'BACKOUT:']) expect(header, k).toContain(k)
  })
})
