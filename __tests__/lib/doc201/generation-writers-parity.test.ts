import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// 20261109150100 re-creates three writers as "the merged body + marked blocks". Removing the marked blocks
// (`-- doc201-generation: begin/end` from section 1, `-- doc201-carry: begin/end` from section 4b), restoring the
// `-- <marker>: was <line>` comments they hold for lines they replace, must give the merged body back, byte for byte. A later task's
// block goes through the same rule.

const read = (f: string) => readFileSync(join(process.cwd(), 'supabase/migrations', f), 'utf8')
const NEW = read('20261109150100_doc201_copy_writers.sql')

const MARKERS = ['doc201-generation', 'doc201-carry']

function fnBlock(sql: string, name: string): string {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`)
  expect(start, `${name} is defined`).toBeGreaterThanOrEqual(0)
  const end = sql.indexOf('\n$$;\n', start)
  expect(end).toBeGreaterThan(start)
  return sql.slice(start, end + '\n$$;\n'.length)
}

function withoutMarkedBlocks(body: string): string {
  const out: string[] = []
  let inBlock: string | null = null
  for (const line of body.split('\n')) {
    const t = line.trim()
    const begin = MARKERS.find((m) => t === `-- ${m}: begin`)
    const end = MARKERS.find((m) => t === `-- ${m}: end`)
    if (begin) {
      expect(inBlock, 'blocks do not nest').toBeNull()
      inBlock = begin
    } else if (end) {
      expect(inBlock, 'end without begin').toBe(end)
      inBlock = null
    } else if (inBlock) {
      const was = `-- ${inBlock}: was `
      const at = line.indexOf(was)
      if (at >= 0 && line.slice(0, at).trim() === '') out.push(line.slice(at + was.length))
    } else {
      out.push(line)
    }
  }
  expect(inBlock, 'every begin has an end').toBeNull()
  return out.join('\n')
}

const CASES: Array<[string, string, string]> = [
  ['doc201_manual_record_write', '20261108140100_doc201_record_write_issue_cas.sql', 'doc201-generation'],
  ['doc201_apply_renewal', '20261107140000_doc201_license_followups.sql', 'doc201-generation'],
  ['doc201_apply_import_writes', '20261031090000_doc201_apply_import_writes.sql', 'doc201-carry'],
]

describe('20261109150100_doc201_copy_writers.sql', () => {
  for (const [fn, merged, marker] of CASES) {
    it(`${fn}: the merged body (${merged}) plus marked blocks only`, () => {
      const mergedBody = fnBlock(read(merged), fn)
      const newBody = fnBlock(NEW, fn)
      expect(mergedBody).not.toContain('-- doc201-generation: begin')
      expect(mergedBody).not.toContain('-- doc201-carry: begin')
      expect(newBody).toContain(`-- ${marker}: begin`)
      expect(withoutMarkedBlocks(newBody)).toBe(mergedBody)
    })

    it(`${fn}: stays service_role only (REVOKE PUBLIC/anon/authenticated, GRANT service_role)`, () => {
      expect(NEW).toContain(`REVOKE ALL ON FUNCTION public.${fn}(jsonb) FROM PUBLIC, anon, authenticated;`)
      expect(NEW).toContain(`GRANT EXECUTE ON FUNCTION public.${fn}(jsonb) TO service_role;`)
      expect(NEW).not.toMatch(new RegExp(`GRANT[^;]*${fn}[^;]*TO[^;]*(anon|authenticated|PUBLIC)`))
    })
  }

  it('the apply_renewal carry block comes after the generation blocks and calls the shared helper once', () => {
    const body = fnBlock(NEW, 'doc201_apply_renewal')
    expect(body.split('doc201_carry_rows(').length - 1).toBe(1)
    expect(body.indexOf('doc201-carry: begin')).toBeGreaterThan(body.lastIndexOf('doc201-generation: end'))
  })

  it('the import carry runs after the marker clear and only for ids this call closed', () => {
    const body = fnBlock(NEW, 'doc201_apply_import_writes')
    expect(body.indexOf('doc201_carry_on_close(')).toBeGreaterThan(body.indexOf('SET pending_renewal_id = NULL'))
    expect(body).toContain('array_agg(conf.id ORDER BY conf.id) INTO v_confirmed, v_conf_ids FROM conf')
  })

  it('keeps the record writer on its jsonb signature (no DROP, so the grants and every SET carry over)', () => {
    expect(NEW).not.toMatch(/DROP FUNCTION/i)
  })

  it('the internal carry helpers have no EXECUTE for any session role or the service role', () => {
    expect(NEW).toContain('REVOKE ALL ON FUNCTION public.doc201_carry_rows(uuid, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;')
    expect(NEW).toContain('REVOKE ALL ON FUNCTION public.doc201_carry_on_close(uuid, date, date) FROM PUBLIC, anon, authenticated, service_role;')
    expect(NEW).not.toMatch(/GRANT[^;]*doc201_carry_(rows|on_close)/)
  })
})
