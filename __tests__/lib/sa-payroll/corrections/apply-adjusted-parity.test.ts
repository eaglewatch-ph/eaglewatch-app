// The adjusted function is a copy of the plain apply (M1 header). This test pins the ONLY places where the two bodies may differ, and that
// everything else is identical AND IN THE SAME ORDER, using the newest definition of each in supabase/migrations. A fix to one that is not
// mirrored in the other, or a statement (a lock, a check) moved relative to a write, makes the ordered comparison differ -> red.
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const DIR = path.resolve(__dirname, '../../../../supabase/migrations')
const norm = (l: string) => l.trim().replace(/\s+/g, ' ')

/** Header (`CREATE OR REPLACE FUNCTION` .. before `AS $$`, whitespace-collapsed: signature, RETURNS, LANGUAGE, SECURITY, every SET pin) and body lines
 *  (after `AS $$`, trimmed and whitespace-collapsed, blank lines dropped) of the LAST definition of `name` across all migrations. */
function newestBody(name: string): { file: string; header: string; lines: string[] } {
  const head = `CREATE OR REPLACE FUNCTION public.${name}(`
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort()
  let found: { file: string; text: string } | null = null
  for (const f of files) {
    const sql = fs.readFileSync(path.join(DIR, f), 'utf8')
    const at = sql.lastIndexOf(head)
    if (at < 0) continue
    const end = sql.indexOf('\n$$;', at)
    if (end < 0) throw new Error(`function ${name} in ${f}: no closing "$$;" line found`)
    found = { file: f, text: sql.slice(at, end) }
  }
  if (!found) throw new Error(`function ${name} not found in any migration`)
  const as = found.text.indexOf('AS $$')
  if (as < 0) throw new Error(`function ${name} in ${found.file}: no "AS $$" found`)
  const header = found.text.slice(0, as).replace(/\s+/g, ' ').trim().replace(/\( /g, '(').replace(/ \)/g, ')')
  const body = found.text.slice(as + 5)
  return { file: found.file, header, lines: body.split('\n').map(norm).filter(Boolean) }
}

/** The adjusted header with the permitted differences taken out (the name and the extra trailing parameter): it must then equal the plain header. */
function adjustedHeaderAsPlain(header: string): string {
  const swaps: [string, string][] = [
    ['apply_sa_soundoff_correction_adjusted(', 'apply_sa_soundoff_correction('],
    [', p_reviewer_proposed_at timestamptz)', ')'],
  ]
  let out = header
  for (const [from, to] of swaps) {
    if (out.split(from).length !== 2) throw new Error(`header: "${from}" must appear exactly once`)
    out = out.replace(from, to)
  }
  return out
}

// The permitted differences. Each edit replaces its lines (an ordered, contiguous run) by ONE token on each side, so the position of the
// difference is part of what is compared. An edit with no plain lines is an insertion: the token goes into the plain body right after `after`.
type Edit = { token: string; plain: string[]; adjusted: string[]; after?: string }
const EDITS: Edit[] = [
  { token: '<<DECLARE v_rev>>', plain: [], adjusted: ['v_rev timestamptz;'], after: 'v_cname text;' },
  { token: '<<ARG CHECK>>',
    plain: [
      'IF p_actor IS NULL OR p_expected_fingerprint IS NULL THEN',
      "RAISE EXCEPTION 'apply_sa_soundoff_correction: actor and fingerprint are required' USING ERRCODE = '22023';",
    ],
    adjusted: [
      'IF p_actor IS NULL OR p_expected_fingerprint IS NULL OR p_reviewer_proposed_at IS NULL THEN',
      "RAISE EXCEPTION 'apply_sa_soundoff_correction_adjusted: actor, fingerprint and reviewer time are required' USING ERRCODE = '22023';",
    ] },
  // inserted between the actor check and the first read of the target, as ONE contiguous block
  { token: '<<ADJUST BLOCK>>', plain: [], after: "IF v_actor IS DISTINCT FROM 'ok' THEN RETURN jsonb_build_object('status', v_actor); END IF;",
    adjusted: [
      '-- ---- the ONLY differences from apply_sa_soundoff_correction (the parity test pins this list) ----',
      '-- Only the three time kinds carry a proposed_at, so only they have a time to adjust.',
      "IF v_c.proposed_at IS NULL THEN RETURN jsonb_build_object('status', 'invalid', 'detail', 'no_time_to_adjust'); END IF;",
      "v_rev := date_trunc('milliseconds', p_reviewer_proposed_at);",
      '-- the same instant the SA asked for (at the millisecond the app compares at) is NOT an adjustment: behave exactly like the plain apply',
      "IF v_rev = date_trunc('milliseconds', v_c.proposed_at) THEN v_rev := NULL; END IF;",
      "IF v_rev IS NOT NULL AND (p_decision_note IS NULL OR btrim(p_decision_note) = '') THEN",
      "RETURN jsonb_build_object('status', 'invalid', 'detail', 'note_required');",
      'END IF;',
      '-- From here on v_c.proposed_at IS the instant to apply (windows, lock set, fingerprint, shape, clash and the write all read it).',
      '-- It is a local copy: the stored proposed_at (what the SA asked for) is never overwritten.',
      'IF v_rev IS NOT NULL THEN v_c.proposed_at := v_rev; END IF;',
    ] },
  { token: '<<STAMP>>', plain: ['before = v_before, after = v_after, created_soundoff_id = v_new'],
    adjusted: ['before = v_before, after = v_after, created_soundoff_id = v_new, reviewer_proposed_at = v_rev'] },
  { token: '<<RETURN APPLIED>>',
    plain: ["RETURN jsonb_build_object('status', 'applied', 'windows', v_win, 'created_soundoff_id', v_new);"],
    adjusted: ["RETURN jsonb_build_object('status', 'applied', 'windows', v_win, 'created_soundoff_id', v_new, 'adjusted', v_rev IS NOT NULL);"] },
]

function indexOfRun(lines: string[], run: string[]): number[] {
  const hits: number[] = []
  for (let i = 0; i + run.length <= lines.length; i++) if (run.every((l, k) => lines[i + k] === l)) hits.push(i)
  return hits
}

/** Replace every permitted difference by its token, IN PLACE. Throws unless each edit is found exactly once on its side. */
function normalise(lines: string[], side: 'plain' | 'adjusted'): string[] {
  let out = [...lines]
  for (const e of EDITS) {
    const run = e[side]
    if (run.length > 0) {
      const hits = indexOfRun(out, run)
      if (hits.length !== 1) throw new Error(`${side}: edit ${e.token} matched ${hits.length} times (want exactly 1)`)
      out.splice(hits[0], run.length, e.token)
    } else {
      const hits = out.map((l, i) => (l === e.after ? i : -1)).filter((i) => i >= 0)
      if (hits.length !== 1) throw new Error(`${side}: anchor for ${e.token} matched ${hits.length} times (want exactly 1): ${e.after}`)
      out = [...out.slice(0, hits[0] + 1), e.token, ...out.slice(hits[0] + 1)]
    }
  }
  return out
}

/** Mutation helper: move the per-SA lock line to just below the FIRST write of the body (a pure reorder: same lines, different order). */
function lockBelowFirstWrite(lines: string[]): string[] {
  const lock = lines.findIndex((l) => l.startsWith("PERFORM pg_advisory_xact_lock(hashtext('sa_payroll_sa:"))
  const write = lines.findIndex((l) => /^(UPDATE|INSERT INTO|DELETE FROM) /.test(l))
  if (lock < 0 || write < 0 || lock > write) throw new Error('mutation helper: lock/write lines not found in the expected order')
  return [...lines.slice(0, lock), ...lines.slice(lock + 1, write + 1), lines[lock], ...lines.slice(write + 1)]
}

describe('apply_sa_soundoff_correction_adjusted is the plain apply plus the pinned differences, in the same order', () => {
  const plain = newestBody('apply_sa_soundoff_correction')
  const adjusted = newestBody('apply_sa_soundoff_correction_adjusted')

  it('the adjusted function lives in the M1 migration (or a newer one), the plain one is found', () => {
    expect(adjusted.file >= '20261029100000').toBe(true)
    expect(plain.lines.length).toBeGreaterThan(100)
  })

  it('the function HEADER (SECURITY mode, every SET pin, language, return type, signature) matches the plain one apart from the name and the extra parameter', () => {
    expect(adjusted.header).toContain('p_reviewer_proposed_at timestamptz')
    expect(plain.header).toContain('SET search_path')   // the pin the comparison exists to protect
    expect(adjustedHeaderAsPlain(adjusted.header)).toBe(plain.header)
  })

  it('mutation control: a dropped or changed SET / SECURITY in the adjusted header makes the header comparison differ', () => {
    for (const bad of [
      adjusted.header.replace(' SET search_path = public, pg_temp', ''),
      adjusted.header.replace('SET search_path = public, pg_temp', 'SET search_path = public'),
      adjusted.header.replace('SECURITY INVOKER', 'SECURITY DEFINER'),
    ]) {
      expect(bad).not.toBe(adjusted.header)
      expect(adjustedHeaderAsPlain(bad)).not.toBe(plain.header)
    }
  })

  it('after normalising the permitted differences the ORDERED bodies are identical (a fix to one must be mirrored in the other)', () => {
    expect(normalise(adjusted.lines, 'adjusted')).toEqual(normalise(plain.lines, 'plain'))
  })

  it('mutation control: one changed line in the plain body makes the ordered comparison differ', () => {
    const mutated = plain.lines.map((l) => (l.includes('48 * 3600') ? l.replace('48 * 3600', '49 * 3600') : l))
    expect(mutated).not.toEqual(plain.lines)
    expect(normalise(adjusted.lines, 'adjusted')).not.toEqual(normalise(mutated, 'plain'))
  })

  it('mutation control: the per-SA lock moved BELOW the first write must go red (its sorted lines are unchanged, so a multiset comparison would stay green)', () => {
    for (const [side, body] of [['plain', plain.lines], ['adjusted', adjusted.lines]] as const) {
      const moved = lockBelowFirstWrite(body)
      expect([...moved].sort()).toEqual([...body].sort())   // a pure reorder
      expect(moved).not.toEqual(body)
      const other = side === 'plain' ? normalise(adjusted.lines, 'adjusted') : normalise(plain.lines, 'plain')
      expect(normalise(moved, side)).not.toEqual(other)
    }
  })

  it('mutation control: dropping the inserted block from the adjusted body, or moving it, is caught', () => {
    const [first] = EDITS[2].adjusted
    const at = adjusted.lines.indexOf(first)
    const block = adjusted.lines.slice(at, at + EDITS[2].adjusted.length)
    expect(block).toEqual(EDITS[2].adjusted)
    const rest = [...adjusted.lines.slice(0, at), ...adjusted.lines.slice(at + block.length)]
    const later = rest.findIndex((l) => l.startsWith('SELECT s.* INTO v_t FROM public.sa_soundoffs s WHERE s.id = v_c.soundoff_id;')) + 1   // just after the target read
    expect(() => normalise(rest, 'adjusted')).toThrow(/ADJUST BLOCK/)   // dropped by index: the block's run is no longer found
    const moved = [...rest.slice(0, later), ...block, ...rest.slice(later)]
    expect(normalise(moved, 'adjusted')).not.toEqual(normalise(plain.lines, 'plain'))
  })
})
