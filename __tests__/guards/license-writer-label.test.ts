// Static guard (201 licence follow-ups, R-10): the LAST definition (CREATE OR REPLACE) of each of the four SECURITY DEFINER functions that
// write employees.license_expiry_date must still label its licence UPDATE for employees_record_license_change:
//   v_prev_writer := current_setting('doc201.license_writer', true);
//   PERFORM set_config('doc201.license_writer', '<its own name>', true);
//   <the ONE UPDATE public.employees ... license_expiry_date statement>
//   PERFORM set_config('doc201.license_writer', COALESCE(v_prev_writer, ''), true);
// A later migration that restates a writer from an older copy would silently drop the label and make its licence changes read as 'other'
// (the "made without the 201 screens" count). A function-level SET is refused for the migration role (spiked on PG 17), so the label is
// statement-scoped, and nothing that can leave the function early (RETURN, EXIT, an exception handler) may sit between the set and the restore.
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const DIR = join(process.cwd(), 'supabase/migrations')

// writer function -> the label it must set
export const WRITERS: Record<string, string> = {
  doc201_manual_record_write: 'manual_record_write',
  doc201_apply_renewal: 'apply_renewal',
  doc201_apply_import_writes: 'import',
  doc201_manual_license_write: 'manual_license_write',
}

const SET_RE = (label: string) => new RegExp(`PERFORM\\s+set_config\\(\\s*'doc201\\.license_writer'\\s*,\\s*'${label}'\\s*,\\s*true\\s*\\)\\s*;`, 'g')
const RESTORE_RE = /PERFORM\s+set_config\(\s*'doc201\.license_writer'\s*,\s*COALESCE\(\s*v_prev_writer\s*,\s*''\s*\)\s*,\s*true\s*\)\s*;/g
const SAVE_RE = /v_prev_writer\s*:=\s*current_setting\(\s*'doc201\.license_writer'\s*,\s*true\s*\)\s*;/g

function stripComments(sql: string): string {
  return sql.split('\n').map((l) => l.replace(/--.*$/, '')).join('\n')
}

/** The body text of the last CREATE OR REPLACE FUNCTION public.<name>( in `sql` (up to its closing $$;), or null. */
export function lastDefinition(sql: string, name: string): string | null {
  const start = sql.lastIndexOf(`CREATE OR REPLACE FUNCTION public.${name}(`)
  if (start < 0) return null
  const end = sql.indexOf('\n$$;', start)
  return end < 0 ? null : sql.slice(start, end + 4)
}

/** Problems with one writer definition (empty = fine). */
export function labelProblems(name: string, label: string, definition: string): string[] {
  const code = stripComments(definition)
  const problems: string[] = []
  if (!/\bv_prev_writer\s+text\s*;/.test(code)) problems.push('v_prev_writer text is not declared')
  const saves = [...code.matchAll(SAVE_RE)]
  const sets = [...code.matchAll(SET_RE(label))]
  const restores = [...code.matchAll(RESTORE_RE)]
  const anySet = [...code.matchAll(/set_config\(\s*'doc201\.license_writer'/g)]
  if (saves.length !== 1) problems.push(`expected one save of the previous label, found ${saves.length}`)
  if (sets.length !== 1) problems.push(`expected exactly one set_config('doc201.license_writer', '${label}', true), found ${sets.length}`)
  if (restores.length !== 1) problems.push(`expected exactly one restore of the previous label, found ${restores.length}`)
  if (anySet.length !== 2) problems.push(`expected exactly two set_config calls on doc201.license_writer, found ${anySet.length}`)
  if (problems.length) return problems
  const setAt = sets[0].index!
  const restoreAt = restores[0].index!
  if (!(saves[0].index! < setAt && setAt < restoreAt)) return ['the order must be save, set, UPDATE, restore']
  const between = code.slice(setAt + sets[0][0].length, restoreAt)
  const updates = [...between.matchAll(/\bUPDATE\s+public\.employees\b[\s\S]*?\blicense_expiry_date\b/g)]
  if (updates.length !== 1) problems.push(`expected exactly one licence UPDATE of employees between the set and the restore, found ${updates.length}`)
  if (/\bUPDATE\s+public\.employees\b/.test(code.slice(0, setAt)) || /\bUPDATE\s+public\.employees\b/.test(code.slice(restoreAt))) {
    problems.push('an UPDATE of employees outside the labelled window (it would read as other)')
  }
  for (const word of ['RETURN', 'EXIT', 'EXCEPTION', 'RAISE', 'BEGIN', 'LOOP', 'CONTINUE']) {
    if (new RegExp(`\\b${word}\\b`).test(between)) problems.push(`${word} between the set and the restore (the label could outlive the statement)`)
  }
  return problems
}

describe('license-writer label guard: the scanner flags the shapes it must', () => {
  const good = `CREATE OR REPLACE FUNCTION public.w(p jsonb) RETURNS void AS $$
DECLARE
  v_prev_writer text;
BEGIN
  v_prev_writer := current_setting('doc201.license_writer', true);
  PERFORM set_config('doc201.license_writer', 'import', true);
  UPDATE public.employees SET license_expiry_date = 1 RETURNING id;
  PERFORM set_config('doc201.license_writer', COALESCE(v_prev_writer, ''), true);
END;
$$;`
  it('accepts a labelled definition', () => expect(labelProblems('w', 'import', good)).toEqual([]))
  it('flags a missing label', () => {
    expect(labelProblems('w', 'import', good.replace(/PERFORM set_config\('doc201\.license_writer', 'import', true\);/, ''))).not.toEqual([])
  })
  it('flags the wrong label', () => expect(labelProblems('w', 'apply_renewal', good)).not.toEqual([]))
  it('flags a missing restore', () => {
    expect(labelProblems('w', 'import', good.replace(/PERFORM set_config\('doc201\.license_writer', COALESCE[^;]*;/, ''))).not.toEqual([])
  })
  it('flags a RETURN between the set and the restore', () => {
    expect(labelProblems('w', 'import', good.replace('RETURNING id;', 'RETURNING id;\n  IF true THEN RETURN; END IF;'))).not.toEqual([])
  })
  it('flags a licence UPDATE outside the window', () => {
    expect(labelProblems('w', 'import', good.replace('END;', "UPDATE public.employees SET license_expiry_date = 2;\nEND;"))).not.toEqual([])
  })
  it('ignores commented-out statements', () => {
    expect(labelProblems('w', 'import', good.replace("PERFORM set_config('doc201.license_writer', 'import', true);", "-- PERFORM set_config('doc201.license_writer', 'import', true);"))).not.toEqual([])
  })
})

describe('license-writer label guard: the last definition of each licence writer in supabase/migrations', () => {
  const files = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort()
  for (const [name, label] of Object.entries(WRITERS)) {
    it(`${name}: labelled '${label}' around its one licence UPDATE`, () => {
      let found: { file: string; def: string } | null = null
      for (const f of files) {
        const def = lastDefinition(readFileSync(join(DIR, f), 'utf8'), name)
        if (def) found = { file: f, def }
      }
      expect(found, `${name} is defined in some migration`).not.toBeNull()
      expect(labelProblems(name, label, found!.def), `last definition of ${name} is in ${found!.file}`).toEqual([])
    })
  }
})
