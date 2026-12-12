import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// #2985. The pgTAP file cannot run the migration's one-time sweep (the migration ran before the test), so it re-runs a copy in
// pg_temp.run_coverage_sweep(). Catches: the migration's UPDATE changing or disappearing while every sweep assertion stays green on the copy.
const p = (rel: string) => fileURLToPath(new URL(rel, import.meta.url))
const MIGRATION = readFileSync(p('../../supabase/migrations/20270120100300_dar_coverage_cap_and_granter_revoke.sql'), 'utf8')
const TEST = readFileSync(p('../../supabase/tests/doc_register_read_scope.test.sql'), 'utf8')

const norm = (sql: string) => sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim()

describe('dar_supervisor_coverage sweep', () => {
  it('the pgTAP copy is the migration statement', () => {
    const mig = MIGRATION.match(/\nUPDATE public\.dar_supervisor_coverage c[\s\S]*?;\n/)
    const copy = TEST.match(/\$f\$\s*(UPDATE public\.dar_supervisor_coverage c[\s\S]*?;)\s*\$f\$/)
    expect(mig).not.toBeNull()
    expect(copy).not.toBeNull()
    expect(norm(copy![1])).toBe(norm(mig![0]))
  })

  it('the pgTAP copy of the ambiguity guard is the migration guard', () => {
    const mig = MIGRATION.match(/DECLARE[\s\S]*?END IF;\s*END \$guard\$;/)
    const copy = TEST.match(/\$f\$\s*(DECLARE[\s\S]*?END IF;\s*END)\s*\$f\$/)
    expect(mig).not.toBeNull()
    expect(copy).not.toBeNull()
    expect(norm(copy![1] + ';')).toBe(norm(mig![0].replace(/ \$guard\$;$/, ';')))
  })
})
