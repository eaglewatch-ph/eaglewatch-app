// lib/movements/__tests__/duplicate-predicate-parity.test.ts
//
// Q-A (PR 4 T24): duplicate detection ignores `cancelled` AND `withdrawn` rows in BOTH places, with ONE predicate:
//   - TypeScript: findDuplicateMovement (lib/movements/duplicate.ts), mirrored in the browser by DuplicateMovementWarning;
//   - SQL: step 5 of gm_file_movement, `review_status NOT IN (...)`; bulk_apply_guard_movement's duplicate SELECT (#1753) and the roster
//     import's two duplicate checks (#1753) carry the same list.
// Two lists in two languages drift silently (a status added on one side only), so this pins them equal by text. Every SQL body is the NEWEST
// `CREATE OR REPLACE FUNCTION` of that function across supabase/migrations (sorted file names, last match wins), so a later replacement that
// drops the predicate turns this red instead of leaving a stale migration green.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { DUPLICATE_IGNORED_REVIEW_STATUSES } from '@/lib/movements/duplicate'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'

const ROOT = process.cwd()
const MIGRATIONS_DIR = join(ROOT, 'supabase/migrations')

/** The newest `CREATE OR REPLACE FUNCTION public.<name>(` statement body (text between its dollar-quote tags) and the file it comes from. */
function newestBody(name: string): { file: string; body: string } {
  let found: { file: string; body: string } | null = null
  for (const file of readdirSync(MIGRATIONS_DIR).filter((n) => n.endsWith('.sql')).sort()) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8')
    for (const m of sql.matchAll(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\(`, 'gi'))) {
      const open = /\bAS\s+(\$[A-Za-z_]*\$)/i.exec(sql.slice(m.index))
      // an in-place edit (a DO block that builds the CREATE at run time from the live prosrc) holds no body text to read: the statement it edits is found in an earlier file
      if (!open && /\$head\$\s*$/.test(sql.slice(Math.max(0, m.index - 8), m.index))) continue
      if (!open) throw new Error(`${file}: no dollar-quote after ${name}`)
      const bodyStart = m.index + open.index + open[0].length
      const bodyEnd = sql.indexOf(open[1], bodyStart)
      if (bodyEnd < 0) throw new Error(`${file}: unterminated body of ${name}`)
      found = { file, body: sql.slice(bodyStart, bodyEnd) }
    }
  }
  if (!found) throw new Error(`no migration defines ${name}`)
  return found
}
// #2900 PR 5: step 5 now lives in the owner-only core that gm_file_movement and its wrappers delegate to.
const MIGRATION = newestBody('_gm_file_movement_core').body
const BULK_APPLY = newestBody('bulk_apply_guard_movement').body
// Code only: comment text may name the statuses in prose; a quoted literal in CODE would be a second list.
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
const DUPLICATE_TS = code(readFileSync(join(ROOT, 'lib/movements/duplicate.ts'), 'utf8'))
const WARNING_TSX = code(readFileSync(join(ROOT, 'lib/movements/DuplicateMovementWarning.tsx'), 'utf8'))

/** The text of step 5 ("duplicate under the lock"): from its banner to the step 6 banner. */
function step5(sql: string): string {
  const start = sql.indexOf('-- ---- 5. duplicate under the lock')
  expect(start, 'step 5 banner not found').toBeGreaterThanOrEqual(0)
  const end = sql.indexOf('-- ---- 6.', start)
  expect(end, 'step 6 banner not found').toBeGreaterThan(start)
  return sql.slice(start, end)
}

/** Every `review_status NOT IN (...)` list in `sql`, whitespace / case normalised, as arrays of status names. */
function notInLists(sql: string): string[][] {
  return [...sql.matchAll(/review_status\s+NOT\s+IN\s*\(([^)]*)\)/gi)].map((m) =>
    m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '').toLowerCase()),
  )
}

describe('duplicate predicate parity (Q-A): TypeScript constant == gm_file_movement step 5', () => {
  it('the constant is exactly cancelled + withdrawn', () => {
    expect([...DUPLICATE_IGNORED_REVIEW_STATUSES]).toEqual(['cancelled', 'withdrawn'])
  })

  it('step 5 has exactly one review_status NOT IN list, and it equals the constant', () => {
    const lists = notInLists(step5(MIGRATION))
    expect(lists).toHaveLength(1)
    expect(lists[0]).toEqual([...DUPLICATE_IGNORED_REVIEW_STATUSES])
  })

  it('that list is the only review_status NOT IN in the whole migration (no second, unpinned copy)', () => {
    expect(notInLists(MIGRATION)).toHaveLength(1)
  })

  it('step 5 keeps duplicate_of IS NULL next to it (the canonical, never another duplicate)', () => {
    const body = step5(MIGRATION).replace(/\s+/g, ' ')
    expect(body).toContain('r.duplicate_of IS NULL AND r.review_status NOT IN')
  })

  it('findDuplicateMovement builds its filter from the constant: no second status literal in duplicate.ts', () => {
    expect(DUPLICATE_TS).toMatch(/\.not\('review_status', 'in', DUPLICATE_IGNORED_REVIEW_STATUSES_FILTER\)/)
    expect(DUPLICATE_TS.match(/'cancelled'/g) ?? []).toHaveLength(1) // the constant only
    expect(DUPLICATE_TS.match(/'withdrawn'/g) ?? []).toHaveLength(1)
  })

  it('DuplicateMovementWarning imports the shared filter and holds no status literal of its own', () => {
    expect(WARNING_TSX).toMatch(/import \{[^}]*DUPLICATE_IGNORED_REVIEW_STATUSES_FILTER[^}]*\} from '@\/lib\/movements\/duplicate'/)
    expect(WARNING_TSX).toMatch(/\.not\('review_status', 'in', DUPLICATE_IGNORED_REVIEW_STATUSES_FILTER\)/)
    expect(WARNING_TSX).not.toMatch(/['"`](cancelled|withdrawn)['"`]/)
  })
})

/** The duplicate SELECT of bulk_apply_guard_movement: from `select r.id into v_dup` to its terminating semicolon. */
function bulkApplyDuplicateSelect(sql: string): string {
  const start = sql.search(/select\s+r\.id\s+into\s+v_dup/i)
  expect(start, 'bulk apply duplicate SELECT not found').toBeGreaterThanOrEqual(0)
  return sql.slice(start, sql.indexOf(';', start)).replace(/\s+/g, ' ').toLowerCase()
}

describe('duplicate predicate parity (#1753): bulk_apply_guard_movement == gm_file_movement step 5', () => {
  const dup = bulkApplyDuplicateSelect(BULK_APPLY)

  it('the newest bulk apply duplicate SELECT has the same review_status list as the constant (and only one)', () => {
    const lists = notInLists(dup)
    expect(lists).toHaveLength(1)
    expect(lists[0]).toEqual([...DUPLICATE_IGNORED_REVIEW_STATUSES])
  })

  it('it keeps the canonical-only and system-filed-AO exclusions of step 5', () => {
    expect(dup).toContain('r.duplicate_of is null')
    expect(dup).toContain(
      `not (r.submitted_by = '${SYSTEM_ACTOR_ID}'::uuid and r.movement_type in ('assignment_order', 'on_duty_borrowed'))`,
    )
    // gm_file_movement step 5 states the same two movement types
    expect(step5(MIGRATION).replace(/\s+/g, ' ')).toContain("r.movement_type IN ('assignment_order', 'on_duty_borrowed')")
  })

  it('it keeps bulk apply\'s own match key: guard + type + date + detachment, oldest first', () => {
    expect(dup).toContain('r.guard_id = g and r.movement_type = p_movement_type')
    expect(dup).toContain('r.effective_date = p_effective_date and r.detachment_id = v_eff_det')
    expect(dup).toMatch(/order by r\.created_at asc, r\.id asc limit 1$/)
  })
})

describe('duplicate predicate parity (#1753): the roster import\'s two duplicate checks carry the same filter', () => {
  const RESEED = newestBody('_reseed_employees_run').body

  /** Every duplicate check of the import: from the nearest SELECT before a `r.duplicate_of IS NULL` to the closing paren line of its subquery. */
  function importChecks(sql: string): string[] {
    return [...sql.matchAll(/r\.duplicate_of IS NULL/g)].map((m) => {
      const from = sql.lastIndexOf('SELECT', m.index!)
      const rest = sql.slice(m.index!)
      return sql.slice(from, m.index! + rest.search(/\n\s*\)/)).replace(/\s+/g, ' ')
    })
  }

  it('both checks (dry-run count and apply NOT EXISTS) have the same review_status list as the constant', () => {
    const checks = importChecks(RESEED)
    expect(checks).toHaveLength(2)
    for (const c of checks) {
      const lists = notInLists(c)
      expect(lists, c).toHaveLength(1)
      expect(lists[0]).toEqual([...DUPLICATE_IGNORED_REVIEW_STATUSES])
    }
  })

  it('the import keeps its own match key (guard + type + date, no detachment): different from gm_file_movement on purpose', () => {
    for (const c of importChecks(RESEED)) {
      expect(c).toContain('r.guard_id = t.employee_id AND r.movement_type = t.new_status AND r.effective_date = t.eff_date')
      expect(c).not.toContain('detachment_id')
    }
    expect(step5(MIGRATION)).toContain('r.detachment_id')
  })
})
