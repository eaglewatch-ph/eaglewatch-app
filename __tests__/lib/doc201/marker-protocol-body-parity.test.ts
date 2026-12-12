import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// #2619 PR-1 restates three live functions (the import commit, the already_current closer, the cleanup wrapper) and moves step 5 of the import into
// doc201_import_confirm_step. A re-typed body silently drops whatever the live function has, so each new body must be the prior one (the LATEST before
// it) plus ONLY the `-- doc201-marker: begin/end` blocks; a block that replaces lines keeps them as `-- doc201-marker: was <line>`. This test removes
// the blocks (restoring the `was` lines) and demands the prior text back byte for byte, and pins the md5 the production pre-check compares against.
// Failure caught: a hunk anchored on the wrong line, a lost SET / label block / ACL line, a prior body that is not the one prod holds.
const read = (f: string) => readFileSync(join(process.cwd(), 'supabase/migrations', f), 'utf8')
const PREV_IMPORT = read('20270105100000_doc201_import_confirm_lock_order.sql')
const PREV_CLOSER = read('20261109150100_doc201_copy_writers.sql')
const M_LOCK = read('20270107100000_doc201_marker_lock_and_clear.sql')
const M_CLOSER = read('20270107100100_doc201_closer_marker_lock.sql')
const M_STEPS = read('20270107100200_doc201_import_marker_steps.sql')
const M_IMPORT = read('20270107100300_doc201_import_marker_protocol.sql')
const M_OWN = read('20270121100200_doc201_import_confirm_needs_marker.sql')

const md5 = (s: string) => createHash('md5').update(s).digest('hex')
function fnStatement(sql: string, name: string): string {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`)
  expect(start, `${name} is defined`).toBeGreaterThanOrEqual(0)
  expect(sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`, start + 1), `${name} is defined once`).toBe(-1)
  const end = sql.indexOf('\n$$;', start)
  expect(end).toBeGreaterThan(start)
  return sql.slice(start, end + '\n$$;'.length)
}
/** prosrc as Postgres stores it: the text between the dollar quotes. */
const prosrc = (stmt: string) => stmt.slice(stmt.indexOf('AS $$') + 'AS $$'.length, stmt.lastIndexOf('$$'))

function withoutMarkedBlocks(text: string, tag = 'doc201-marker'): string {
  const out: string[] = []
  let inBlock = false
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (t === `-- ${tag}: begin`) {
      expect(inBlock, 'blocks do not nest').toBe(false)
      inBlock = true
    } else if (t === `-- ${tag}: end`) {
      expect(inBlock, 'end without begin').toBe(true)
      inBlock = false
    } else if (inBlock) {
      const was = `-- ${tag}: was `
      const at = line.indexOf(was)
      if (at >= 0 && line.slice(0, at).trim() === '') out.push(line.slice(at + was.length))
    } else out.push(line)
  }
  expect(inBlock, 'every begin has an end').toBe(false)
  return out.join('\n')
}
/** Step 5 of the 20270105100000 import: from its comment line to its closing END IF (the RETURN follows). */
function step5Of(stmt: string): { text: string; without: string } {
  const a = stmt.indexOf('  -- 5. Renewal confirmations, under the same fence')
  const marker = '\n  END IF;\n\n  RETURN jsonb_build_object('
  const b = stmt.indexOf(marker, a) + '\n  END IF;'.length
  expect(a).toBeGreaterThan(0)
  return { text: stmt.slice(a, b), without: stmt.slice(0, a) + stmt.slice(b).replace(/^\n/, '') }
}

describe('20270107100300: doc201_apply_import_writes', () => {
  const prev = fnStatement(PREV_IMPORT, 'doc201_apply_import_writes')
  const next = fnStatement(M_IMPORT, 'doc201_apply_import_writes')

  it('the prior body is the one the production pre-check pins (md5 of the 20270105100000 body)', () => {
    expect(md5(prosrc(prev))).toBe('42d4674c99f652a7cc803eaf3206d7f1')
    expect(M_IMPORT).toContain('42d4674c99f652a7cc803eaf3206d7f1')
  })

  it('minus its marked blocks it is the 20270105100000 body with step 5 removed (step 5 now lives in doc201_import_confirm_step)', () => {
    expect(next).toContain('-- doc201-marker: begin')
    expect(withoutMarkedBlocks(next)).toBe(step5Of(prev).without)
  })

  it('keeps every SET, SECURITY DEFINER, the license-writer label and service_role only', () => {
    expect(next).toMatch(/SECURITY DEFINER\nSET search_path = public\nSET statement_timeout = '120s'\nAS \$\$/)
    expect(next).toContain("PERFORM set_config('doc201.license_writer', 'import', true);")
    expect(M_IMPORT).toContain('REVOKE ALL ON FUNCTION public.doc201_apply_import_writes(jsonb) FROM PUBLIC, anon, authenticated;')
    expect(M_IMPORT).toContain('GRANT EXECUTE ON FUNCTION public.doc201_apply_import_writes(jsonb) TO service_role;')
  })

  it('takes the marker locks before step 2 locks any record, and keeps confirmedIds next to the new result keys', () => {
    expect(next.indexOf('doc201_import_marker_locks(p)')).toBeGreaterThan(next.indexOf('doc201_batch_committed'))
    expect(next.indexOf('doc201_import_marker_locks(p)')).toBeLessThan(next.indexOf('FOR NO KEY UPDATE;'))
    expect(next).toContain("'confirmedIds', to_jsonb(v_import_confirmed), 'skippedMarkerIds', to_jsonb(v_skipped_ids), 'fenceSkipped', v_fence_skipped);")
  })
})

describe('20270107100200: doc201_import_confirm_step / doc201_import_marker_locks', () => {
  const step = fnStatement(M_STEPS, 'doc201_import_confirm_step')
  const prev5 = step5Of(fnStatement(PREV_IMPORT, 'doc201_apply_import_writes')).text

  it('its step-5 region minus the marked blocks is the 20270105100000 step 5 text, byte for byte', () => {
    const a = step.indexOf('  -- 5. Renewal confirmations, under the same fence')
    const b = step.indexOf('\n  END IF;\n\n  RETURN jsonb_build_object(', a) + '\n  END IF;'.length
    expect(a).toBeGreaterThan(0)
    expect(withoutMarkedBlocks(step.slice(a, b))).toBe(prev5)
  })

  it('both helpers: SECURITY DEFINER, SET search_path = public ONLY, no EXECUTE for anyone (service_role included)', () => {
    for (const [name, sig] of [['doc201_import_marker_locks', 'jsonb'], ['doc201_import_confirm_step', 'jsonb']]) {
      const stmt = fnStatement(M_STEPS, name)
      expect(stmt).toMatch(/SECURITY DEFINER\nSET search_path = public\nAS \$\$/)
      expect(M_STEPS).toContain(`REVOKE ALL ON FUNCTION public.${name}(${sig}) FROM PUBLIC, anon, authenticated, service_role;`)
    }
    expect(M_STEPS).not.toMatch(/GRANT[^;]*doc201_import_/)
  })

  it('the fence is compared as a timestamp, never as text, and a pending / approved submission keeps its marker', () => {
    expect(step).toContain("s.updated_at = (v_fences->>(s.id::text))::timestamptz")
    expect(step).not.toMatch(/to_char\(/)
    expect(step).toContain("x.status IN ('pending', 'approved')")
  })
})

describe('20270107100100: doc201_close_submission_already_current', () => {
  const prev = fnStatement(PREV_CLOSER, 'doc201_close_submission_already_current')
  const next = fnStatement(M_CLOSER, 'doc201_close_submission_already_current')

  it('the prior body is the one the production pre-check pins (md5 of the 20261109150100 body)', () => {
    expect(md5(prosrc(prev))).toBe('cf11ca1799bc2b9a1e9215e47a6159ae')
    expect(M_CLOSER).toContain('cf11ca1799bc2b9a1e9215e47a6159ae')
  })

  it('minus its marked blocks (was lines restored) it is the 20261109150100 body, byte for byte', () => {
    expect(withoutMarkedBlocks(next)).toBe(prev)
  })

  it('keeps the SET list and service_role only; takes K, then the employee key share, then the record lock', () => {
    expect(next).toMatch(/SECURITY DEFINER\nSET search_path = public\nSET lock_timeout = '10s'\nSET statement_timeout = '30s'\nAS \$\$/)
    expect(M_CLOSER).toContain('REVOKE ALL ON FUNCTION public.doc201_close_submission_already_current(uuid, uuid, date, date) FROM PUBLIC, anon, authenticated;')
    expect(M_CLOSER).toContain('GRANT EXECUTE ON FUNCTION public.doc201_close_submission_already_current(uuid, uuid, date, date) TO service_role;')
    const i = (s: string) => next.indexOf(s)
    expect(i('PERFORM public.doc201_marker_lock(')).toBeLessThan(i('em.id = v_s.employee_id FOR KEY SHARE;'))
    expect(i('em.id = v_s.employee_id FOR KEY SHARE;')).toBeLessThan(i('INTO v_rec_id FROM'))
  })
})

describe('20270107100000: the cleanup wrapper and the two internal helpers', () => {
  it('the prior wrapper body is the one the production pre-check pins (md5 of the 20270105100000 body)', () => {
    expect(md5(prosrc(fnStatement(PREV_IMPORT, 'doc201_clear_renewal_marker')))).toBe('54ebff6f5cddeb9d53de0c3124e4a0c9')
    expect(M_LOCK).toContain('54ebff6f5cddeb9d53de0c3124e4a0c9')
  })

  it('wrapper: SET list and ACL kept; K before the record lock; only rejected / withdrawn are released (was: status <> pending)', () => {
    const w = fnStatement(M_LOCK, 'doc201_clear_renewal_marker')
    expect(w).toMatch(/RETURNS integer\nLANGUAGE plpgsql\nSECURITY DEFINER\nSET search_path = public\nAS \$\$/)
    expect(w.indexOf('doc201_marker_lock(')).toBeLessThan(w.indexOf('FOR NO KEY UPDATE'))
    expect(w).toContain("ARRAY['rejected', 'withdrawn']")
    expect(w).not.toContain("<> 'pending'")
    expect(M_LOCK).toContain('REVOKE ALL ON FUNCTION public.doc201_clear_renewal_marker(uuid) FROM PUBLIC, anon, authenticated;')
    expect(M_LOCK).toContain('GRANT EXECUTE ON FUNCTION public.doc201_clear_renewal_marker(uuid) TO service_role;')
  })

  it('marker_lock and release_row: no EXECUTE for anyone, search_path pinned', () => {
    expect(M_LOCK).toContain('REVOKE ALL ON FUNCTION public.doc201_marker_lock(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;')
    expect(M_LOCK).toContain('REVOKE ALL ON FUNCTION public.doc201_marker_release_row(uuid, uuid, text[]) FROM PUBLIC, anon, authenticated, service_role;')
    expect(M_LOCK).not.toMatch(/GRANT[^;]*doc201_marker_(lock|release_row)/)
    expect(fnStatement(M_LOCK, 'doc201_marker_release_row')).toMatch(/SECURITY DEFINER\nSET search_path = public\nAS \$\$/)
  })
})

// #2664: the confirm step restated with the marker-ownership predicate (20270121100200). Same rule as above, with the tag doc201-needs-marker: the prior
// body comes back byte for byte once the marked block is removed, so only the predicate (plus header / COMMENT text) differs.
describe('20270121100200: marker ownership on the import confirm step', () => {
  const TAG = 'doc201-needs-marker'
  const prevStep = fnStatement(M_STEPS, 'doc201_import_confirm_step')
  const nextStep = fnStatement(M_OWN, 'doc201_import_confirm_step')

  it('the prior body is the one the production pre-check pins (md5 of the 20270107100200 body)', () => {
    expect(md5(prosrc(prevStep))).toBe('d349a458807a5f0ac3f321583c2650b2')
    expect(M_OWN).toContain('d349a458807a5f0ac3f321583c2650b2')
  })

  it('minus its marked block the restate is the prior body, byte for byte (same result keys)', () => {
    expect(nextStep).toContain(`-- ${TAG}: begin`)
    expect(withoutMarkedBlocks(nextStep, TAG)).toBe(prevStep)
  })

  it('the predicate reads the own (employee, type) record and takes no lock of its own (a wait would reopen the submission -> record cycle)', () => {
    expect(nextStep).toContain('o.employee_id = s.employee_id AND o.document_type_id = s.document_type_id AND o.pending_renewal_id = s.id')
    const locks = (s: string) => (s.match(/FOR (NO KEY )?(UPDATE|SHARE)/g) ?? []).length
    expect(locks(nextStep)).toBe(locks(prevStep))
  })

  it('keeps the SET list and the ACL: no EXECUTE for anyone, search_path only', () => {
    expect(nextStep).toMatch(/SECURITY DEFINER\nSET search_path = public\nAS \$\$/)
    expect(M_OWN).toContain('REVOKE ALL ON FUNCTION public.doc201_import_confirm_step(jsonb) FROM PUBLIC, anon, authenticated, service_role;')
  })
})
