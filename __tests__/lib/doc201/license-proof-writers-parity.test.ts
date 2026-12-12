import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// 20261114100000 re-creates three writers as "the body of 20261109150100 + ONE `-- doc201-license-proof: begin/end` block" (R2-B1 / R2-B2:
// the licence scan proof is written by the validated writers, never inferred). Removing the marked block must give the previous body back,
// byte for byte, so nothing else (SET clauses, SECURITY DEFINER, logic) drifted; the grants and the COMMENT are carried too.

const read = (f: string) => readFileSync(join(process.cwd(), 'supabase/migrations', f), 'utf8')
const PREV = read('20261109150100_doc201_copy_writers.sql')
const NEW = read('20261114100000_doc201_license_versions.sql')
const MARKER = 'doc201-license-proof'

function fnBlock(sql: string, name: string): string {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`)
  expect(start, `${name} is defined`).toBeGreaterThanOrEqual(0)
  const end = sql.indexOf('\n$$;\n', start)
  expect(end).toBeGreaterThan(start)
  return sql.slice(start, end + '\n$$;\n'.length)
}

function withoutProofBlock(body: string): string {
  const out: string[] = []
  let inBlock = false
  for (const line of body.split('\n')) {
    const t = line.trim()
    if (t === `-- ${MARKER}: begin`) { expect(inBlock, 'blocks do not nest').toBe(false); inBlock = true; continue }
    if (t === `-- ${MARKER}: end`) { expect(inBlock, 'end without begin').toBe(true); inBlock = false; continue }
    if (!inBlock) out.push(line)
  }
  expect(inBlock, 'every begin has an end').toBe(false)
  return out.join('\n')
}

const WRITERS: Array<[string, string]> = [
  ['doc201_manual_record_write', '(jsonb)'],
  ['doc201_apply_renewal', '(jsonb)'],
  ['doc201_license_scan_only_write', '(uuid, uuid, uuid, uuid, text, text, int, text, uuid)'],
]

// the statements that follow a function in the file: COMMENT ON, REVOKE, GRANT (everything up to the next blank line after the function)
function trailer(sql: string, name: string, sig: string): string[] {
  return sql.split('\n').filter((l) => l.includes(`FUNCTION public.${name}${sig}`) && /^(REVOKE|GRANT)/.test(l))
}

describe('20261114100000_doc201_license_versions.sql: no backfill (R5-F1)', () => {
  // Owner decision 2026-11-12: proofs come only from the validated writers; scans filed before deploy stay unproven. A fresh stack has no
  // data, so a pgTAP row count cannot see a reintroduced backfill: check the statement text instead.
  it('inserts into doc201_license_scan_proofs only inside doc201_record_license_scan_proof', () => {
    const code = NEW.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n')
    const inserts = [...code.matchAll(/INSERT\s+INTO\s+(?:public\.)?"?doc201_license_scan_proofs\b/gi)]
    expect(inserts.length, 'exactly one INSERT into the proof table in the whole migration').toBe(1)
    const helper = fnBlock(code, 'doc201_record_license_scan_proof')
    expect(helper.match(/INSERT\s+INTO\s+(?:public\.)?"?doc201_license_scan_proofs\b/gi)?.length).toBe(1)
    expect(code).toContain("CHECK (writer IN ('apply_renewal', 'manual_record_write', 'license_scan_only_write'))")
  })
})

describe('20261114100000_doc201_license_versions.sql: the three licence-scan writers', () => {
  for (const [fn, sig] of WRITERS) {
    it(`${fn}: the previous body (20261109150100) plus exactly one marked proof call`, () => {
      const prev = fnBlock(PREV, fn)
      const next = fnBlock(NEW, fn)
      expect(prev).not.toContain(MARKER)
      expect(next.split(`-- ${MARKER}: begin`).length - 1).toBe(1)
      expect(next.split('doc201_record_license_scan_proof(').length - 1).toBe(1)
      expect(withoutProofBlock(next)).toBe(prev)
    })

    it(`${fn}: keeps the service_role-only grants and the previous COMMENT`, () => {
      expect(trailer(NEW, fn, sig)).toEqual(trailer(PREV, fn, sig))
      expect(trailer(NEW, fn, sig).length).toBe(2)
      const comment = (sql: string) => {
        const at = sql.indexOf(`COMMENT ON FUNCTION public.${fn}${sig} IS`)
        expect(at).toBeGreaterThanOrEqual(0)
        return sql.slice(at, sql.indexOf(';\n', at))
      }
      expect(comment(NEW)).toBe(comment(PREV))
    })
  }

  it('the proof helper has no EXECUTE for any session role or the service role, and is never granted', () => {
    expect(NEW).toContain('REVOKE ALL ON FUNCTION public.doc201_record_license_scan_proof(uuid, text, boolean) FROM PUBLIC, anon, authenticated, service_role;')
    expect(NEW).not.toMatch(/GRANT[^;]*doc201_record_license_scan_proof/)
  })

  it('the manual writer records a proof only when this call wrote a Security License scan (an unrelated hand save proves nothing)', () => {
    const body = fnBlock(NEW, 'doc201_manual_record_write')
    expect(body).toMatch(/IF v_has_a AND v_lgen IS NOT NULL THEN\s+PERFORM public\.doc201_record_license_scan_proof\(v_a_id, 'manual_record_write', true\);/)
    expect(body.indexOf(`${MARKER}: begin`)).toBeGreaterThan(body.indexOf('-- END doc201-license-sync'))
  })

  it('apply_renewal records after the licence write and the carry; the scan-only writer after its UPDATE', () => {
    const apply = fnBlock(NEW, 'doc201_apply_renewal')
    expect(apply.indexOf(`${MARKER}: begin`)).toBeGreaterThan(apply.indexOf('UPDATE public.employees SET license_expiry_date = v_expiry_date'))
    expect(apply.indexOf(`${MARKER}: begin`)).toBeGreaterThan(apply.indexOf('doc201-carry: end'))
    const scan = fnBlock(NEW, 'doc201_license_scan_only_write')
    expect(scan.indexOf(`${MARKER}: begin`)).toBeGreaterThan(scan.indexOf('UPDATE public.employee_document_records r'))
  })

  it('R3-F1: only the scan-only writer (token compared under the employee lock) skips the record-expiry equality; the other two keep it', () => {
    expect(fnBlock(NEW, 'doc201_license_scan_only_write')).toContain("doc201_record_license_scan_proof(p_record_id, 'license_scan_only_write', false);")
    expect(fnBlock(NEW, 'doc201_apply_renewal')).toMatch(/'apply_renewal', true\);/)
    expect(fnBlock(NEW, 'doc201_manual_record_write')).toContain("'manual_record_write', true);")
    expect(NEW).toContain('AND (NOT p_match_record_expiry OR r.expiry_date = e.license_expiry_date)')
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------
// 20261115100000 (licence follow-ups, R-10 / R-12): the four licence writers carry a statement-scoped writer label around their ONE
// licence UPDATE, and doc201_manual_record_write replaces its `doc201-license-proof` block. Removing the marked blocks must give the
// previous (latest) definition back, byte for byte.
// ---------------------------------------------------------------------------------------------------------------------------------
const NEW2 = read('20261115100000_doc201_license_changes_and_manual_proof.sql')
const W_MARKER = 'doc201-license-writer'

function stripBlocks(body: string, marker: string): string {
  const out: string[] = []
  let inBlock = false
  for (const line of body.split('\n')) {
    const t = line.trim()
    if (t === `-- ${marker}: begin`) { expect(inBlock, 'blocks do not nest').toBe(false); inBlock = true; continue }
    if (t === `-- ${marker}: end`) { expect(inBlock, 'end without begin').toBe(true); inBlock = false; continue }
    if (!inBlock) out.push(line)
  }
  expect(inBlock, 'every begin has an end').toBe(false)
  return out.join('\n')
}
function blocks(body: string, marker: string): string[][] {
  const res: string[][] = []
  let cur: string[] | null = null
  for (const line of body.split('\n')) {
    const t = line.trim()
    if (t === `-- ${marker}: begin`) { cur = []; continue }
    if (t === `-- ${marker}: end`) { res.push(cur!); cur = null; continue }
    if (cur) cur.push(t)
  }
  return res
}
const codeLines = (b: string[]) => b.filter((l) => l && !l.startsWith('--'))

// the writer, the migration holding its latest pre-image, and the label
const LICENCE_WRITERS: Array<{ fn: string; pre: string; label: string }> = [
  { fn: 'doc201_manual_record_write', pre: '20261114100000_doc201_license_versions.sql', label: 'manual_record_write' },
  { fn: 'doc201_apply_renewal', pre: '20261114100000_doc201_license_versions.sql', label: 'apply_renewal' },
  { fn: 'doc201_apply_import_writes', pre: '20261109150100_doc201_copy_writers.sql', label: 'import' },
  { fn: 'doc201_manual_license_write', pre: '20261107140000_doc201_license_followups.sql', label: 'manual_license_write' },
]

describe('20261115100000: the four licence writers (R-10)', () => {
  for (const { fn, pre, label } of LICENCE_WRITERS) {
    const prevSql = read(pre)
    it(`${fn}: the previous definition (${pre.slice(0, 14)}) plus only the marked ${W_MARKER} blocks${fn === 'doc201_manual_record_write' ? ' and the replaced proof block' : ''}`, () => {
      const prev = fnBlock(prevSql, fn)
      const next = fnBlock(NEW2, fn)
      expect(prev).not.toContain(W_MARKER)
      const noWriter = stripBlocks(next, W_MARKER)
      if (fn === 'doc201_manual_record_write') {
        expect(stripBlocks(noWriter, MARKER)).toBe(stripBlocks(prev, MARKER))
      } else {
        expect(noWriter).toBe(prev)
      }
    })

    it(`${fn}: exactly three marked blocks (DECLARE, set, restore) with only the label statements in them`, () => {
      const bs = blocks(fnBlock(NEW2, fn), W_MARKER)
      expect(bs.length).toBe(3)
      expect(codeLines(bs[0])).toEqual(['v_prev_writer text;'])
      expect(codeLines(bs[1])).toEqual([
        "v_prev_writer := current_setting('doc201.license_writer', true);",
        `PERFORM set_config('doc201.license_writer', '${label}', true);`,
      ])
      expect(codeLines(bs[2])).toEqual(["PERFORM set_config('doc201.license_writer', COALESCE(v_prev_writer, ''), true);"])
    })

    it(`${fn}: signature, SET clauses and header unchanged; grants and COMMENT carried`, () => {
      const head = (b: string) => b.slice(0, b.indexOf('AS $$'))
      expect(head(fnBlock(NEW2, fn))).toBe(head(fnBlock(prevSql, fn)))
      expect(head(fnBlock(NEW2, fn))).not.toContain('doc201.license_writer')
      expect(trailer(NEW2, fn, '(jsonb)')).toEqual(trailer(prevSql, fn, '(jsonb)'))
      expect(trailer(NEW2, fn, '(jsonb)').length).toBe(2)
      const comment = (sql: string) => {
        const at = sql.indexOf(`COMMENT ON FUNCTION public.${fn}(jsonb) IS`)
        expect(at).toBeGreaterThanOrEqual(0)
        return sql.slice(at, sql.indexOf(';\n', at))
      }
      expect(comment(NEW2)).toBe(comment(prevSql))
    })

    it(`${fn}: defined once in the file, with exactly one set and one restore of the label`, () => {
      const code = NEW2.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n')
      expect(code.split(`CREATE OR REPLACE FUNCTION public.${fn}(`).length - 1).toBe(1)
      const body = fnBlock(code, fn)
      expect(body.split("set_config('doc201.license_writer'").length - 1).toBe(2)
    })
  }

  it('only the four licence writers (and the three new functions) are defined', () => {
    const names = [...NEW2.matchAll(/CREATE OR REPLACE FUNCTION public\.(\w+)\(/g)].map((m) => m[1]).sort()
    expect(names).toEqual([
      'doc201_apply_import_writes', 'doc201_apply_renewal', 'doc201_license_changes_guard', 'doc201_manual_license_write',
      'doc201_manual_record_write', 'employees_record_license_change',
    ])
  })

  it('no INSERT into the proof table anywhere in the new file (the helper of 20261114100000 is the only writer)', () => {
    const code = NEW2.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n')
    expect(code).not.toMatch(/INSERT\s+INTO\s+(?:public\.)?"?doc201_license_scan_proofs\b/i)
  })
})

describe('20261115100000: doc201_manual_record_write proof block (R-12 / R-13)', () => {
  const body = fnBlock(NEW2, 'doc201_manual_record_write')
  const proofBlocks = blocks(body, MARKER)

  it('two marked proof blocks: the DECLARE lines and the proof block', () => {
    expect(proofBlocks.length).toBe(2)
    expect(codeLines(proofBlocks[0])).toEqual(['v_cur_gen    uuid;', 'v_lesc_scan  boolean;'])
  })

  it('the proof block sits after the licence sync and keeps the key-absent call (record expiry equality)', () => {
    expect(body.indexOf(`${MARKER}: begin`, body.indexOf('-- END doc201-license-sync'))).toBeGreaterThan(body.indexOf('-- END doc201-license-sync'))
    const code = codeLines(proofBlocks[1]).join('\n')
    // key ABSENT: today's call, unchanged
    expect(code).toMatch(/ELSIF v_lgen IS NOT NULL THEN\s+PERFORM public\.doc201_record_license_scan_proof\(v_a_id, 'manual_record_write', true\);\s+END IF;\s+END IF;$/)
    expect(code).toMatch(/IF v_lesc_scan AND p \? 'seen_license_generation' AND NOT v_lic_synced THEN/)
  })

  it('v_lesc_scan is computed inside the block (no marked line in the pre-mint block)', () => {
    const code = codeLines(proofBlocks[1]).join('\n')
    expect(code).toMatch(/v_lesc_scan := v_op IN \('insert', 'update'\) AND v_lesc_id IS NOT NULL AND v_a_typ = v_lesc_id\s+AND v_has_file AND \(v_row->>'file_path'\) IS NOT NULL;/)
    expect(body.split('v_lesc_scan').length - 1).toBe(proofBlocks.flat().join('\n').split('v_lesc_scan').length - 1)
  })

  it('a stale or JSON-null key refuses (doc201_license_changed) under the employee lock; a matching key proves with false', () => {
    const code = codeLines(proofBlocks[1]).join('\n')
    expect(code).toMatch(/SELECT em\.license_generation INTO v_cur_gen FROM public\.employees em WHERE em\.id = v_a_emp FOR SHARE;/)
    expect(code).toMatch(/\(CASE WHEN jsonb_typeof\(p->'seen_license_generation'\) = 'string' THEN \(p->>'seen_license_generation'\)::uuid END\)\s+IS DISTINCT FROM v_cur_gen THEN\s+RAISE EXCEPTION 'doc201_license_changed' USING ERRCODE = 'P0001';/)
    expect(code).toMatch(/IF v_op = 'update' AND v_b_exp IS NOT DISTINCT FROM v_a_exp THEN\s+PERFORM public\.doc201_record_license_scan_proof\(v_a_id, 'manual_record_write', false\);/)
    // the shape of the three proof calls: one false (seen token checked), two true
    expect(code.split("'manual_record_write', false)").length - 1).toBe(1)
    expect(code.split("'manual_record_write', true)").length - 1).toBe(2)
  })

  it('the lock order and the import deadlock window are documented (R-13)', () => {
    const text = proofBlocks[1].join('\n')
    expect(text).toContain('LOCK ORDER')
    expect(text).toContain('doc201_apply_import_writes')
    expect(text).toContain('40P01')
  })
})

describe('20261115100000: copy boundary and A6 seed (R-11)', () => {
  const code = NEW2.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n')

  it('lock_timeout 5s, then CREATE TRIGGER, then the ledger copy, all in one DO block, ordered by recorded_at, id', () => {
    const doStart = code.indexOf('DO $license_changes$')
    expect(doStart).toBeGreaterThan(0)
    const lock = code.indexOf("SET LOCAL lock_timeout = '5s';", doStart)
    const trig = code.indexOf('CREATE TRIGGER trg_employees_license_changes', doStart)
    const copy = code.indexOf('INSERT INTO public.doc201_license_changes', doStart)
    const end = code.indexOf('$license_changes$;', doStart + 10)
    expect(lock).toBeGreaterThan(doStart)
    expect(trig).toBeGreaterThan(lock)
    expect(copy).toBeGreaterThan(trig)
    expect(end).toBeGreaterThan(copy)
    expect(code.slice(copy, end)).toMatch(/ORDER BY v\.recorded_at, v\.id;/)
    // the trigger is created nowhere else
    expect(code.split('CREATE TRIGGER trg_employees_license_changes').length - 1).toBe(1)
  })

  it('the pgTAP copy statement is the same statement as the migration copy', () => {
    const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
    const stmt = (sql: string) => {
      const at = sql.indexOf('INSERT INTO public.doc201_license_changes\n')
      expect(at, 'copy statement present').toBeGreaterThanOrEqual(0)
      return norm(sql.slice(at, sql.indexOf('ORDER BY v.recorded_at, v.id', at) + 'ORDER BY v.recorded_at, v.id'.length))
    }
    const tap = readFileSync(join(process.cwd(), 'supabase/tests/doc201_license_changes.test.sql'), 'utf8')
    expect(stmt(tap)).toBe(stmt(code))
  })

  it('seeds the weekly digest registry row exactly once, idempotently', () => {
    expect(code.split("'doc201.license_offscreen_digest'").length - 1).toBe(1)
    expect(code).toMatch(/ON CONFLICT \(source, key\) DO NOTHING;\s*$/)
  })
})
