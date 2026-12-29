// Issue #1819: the reseed wrong-person guard (`drop_name_code_conflicts`) must resolve the employee the RPC
// would match with the RPC's own cascade (detachment_aliases.match_employee): direct code, then the HIGHEST
// held prev_code. Before the fix it only looked at the row's own code, so a row with an unknown new code whose
// prev code belonged to a DIFFERENT person was imported and overwrote that person's record.
// Python stdlib only; no network, no Supabase.
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SCRIPTS = join(__dirname, '..')
const PYTHON = existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3'

const DRIVER = [
  'import json, sys',
  'sys.path.insert(0, sys.argv[1])',
  'import reseed_name_code_guard as g',
  'case = json.loads(sys.argv[2])',
  'rows = [case["row"]]',
  'dropped = g.drop_name_code_conflicts(rows, case["names"])',
  'print(json.dumps({"dropped": dropped, "kept": len(rows)}))',
].join('\n')

type Out = { dropped: Array<Record<string, string | null>>; kept: number }

function run(row: Record<string, unknown>, names: Record<string, string>): Out {
  const out = execFileSync(PYTHON, ['-c', DRIVER, SCRIPTS, JSON.stringify({ row, names })], {
    encoding: 'utf8',
  })
  return JSON.parse(out.trim().split('\n').pop() as string)
}

const SHEET = 'Morvel, Brisa P.'
const TAVOLO = 'Tavolo, Quenti V.'
const row = (over: Record<string, unknown> = {}) => ({
  guard_code: '20001',
  name: SHEET,
  status: 'on_duty',
  prev_codes: ['14600'],
  ...over,
})

describe('drop_name_code_conflicts resolves the RPC match (own code, then highest prev_code)', () => {
  it('drops a row whose unknown code matches, via a previous code, a different person (the issue example)', () => {
    const r = run(row(), { '14600': TAVOLO })
    expect(r.kept).toBe(0)
    expect(r.dropped).toHaveLength(1)
    expect(r.dropped[0]).toMatchObject({
      guard_code: '20001',
      sheet_name: SHEET,
      db_name: TAVOLO,
      status: 'on_duty',
      matched_code: '14600',
      matched_by: 'prev_code',
    })
  })

  it('keeps the row when the prev code holder has the same person name', () => {
    const r = run(row(), { '14600': 'Morvel, Brisa P.' })
    expect(r.kept).toBe(1)
    expect(r.dropped).toEqual([])
  })

  it('still drops a direct-code conflict, reported as matched_by direct', () => {
    const r = run(row({ guard_code: '14600', prev_codes: [] }), { '14600': TAVOLO })
    expect(r.kept).toBe(0)
    expect(r.dropped[0]).toMatchObject({ guard_code: '14600', matched_code: '14600', matched_by: 'direct' })
  })

  it('keeps the row when its own code is held by a matching name, even with a conflicting prev code (direct wins)', () => {
    const r = run(row({ guard_code: '20001' }), { '20001': 'Morvel, Brisa P.', '14600': TAVOLO })
    expect(r.kept).toBe(1)
    expect(r.dropped).toEqual([])
  })

  it('with two held prev codes, the HIGHEST decides', () => {
    const prev = ['14600', '15000']
    // conflict on the highest -> dropped
    const hi = run(row({ prev_codes: prev }), { '14600': 'Morvel, Brisa P.', '15000': TAVOLO })
    expect(hi.kept).toBe(0)
    expect(hi.dropped[0]).toMatchObject({ matched_code: '15000', matched_by: 'prev_code' })
    // conflict only on the lower -> kept
    const lo = run(row({ prev_codes: prev }), { '14600': TAVOLO, '15000': 'Morvel, Brisa P.' })
    expect(lo.kept).toBe(1)
    expect(lo.dropped).toEqual([])
  })

  it('keeps the row when the highest prev code holder has no name (empty name never conflicts)', () => {
    const r = run(row({ prev_codes: ['14600', '15000'] }), { '14600': TAVOLO, '15000': '' })
    expect(r.kept).toBe(1)
    expect(r.dropped).toEqual([])
  })

  it('keeps rows with no code, or an unknown code without prev codes', () => {
    expect(run(row({ guard_code: null, prev_codes: [] }), { '14600': TAVOLO }).kept).toBe(1)
    expect(run(row({ guard_code: '20001', prev_codes: [] }), { '14600': TAVOLO }).kept).toBe(1)
    expect(run(row({ guard_code: '20001', prev_codes: undefined }), { '14600': TAVOLO }).kept).toBe(1)
  })

  it('module self-test passes', () => {
    const out = execFileSync(PYTHON, [join(SCRIPTS, 'reseed_name_code_guard.py')], { encoding: 'utf8' })
    expect(out).toContain('self-test OK')
  })
})

// The parser: its DB-side wrapper must hand the guard EVERY coded employee, nameless ones included.
describe('parser drop_name_code_conflicts_from_db', () => {
  const parser = 'reseed_employees_from_xls.py'
  const WRAP = [
    'import importlib.util, io, contextlib, json, sys, types',
    'sys.modules["openpyxl"] = types.SimpleNamespace(load_workbook=None)',
    'spec = importlib.util.spec_from_file_location("parser_under_test", sys.argv[1])',
    'p = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(p)',
    'emps = json.loads(sys.argv[2])',
    'p.http_get = lambda url, key, path: emps if "offset=0" in path else []',
    'rows = [json.loads(sys.argv[3])]',
    'buf = io.StringIO()',
    'with contextlib.redirect_stdout(buf):',
    '    dropped = p.drop_name_code_conflicts_from_db(rows, "u", "k")',
    'print(json.dumps({"dropped": dropped, "kept": len(rows), "out": buf.getvalue()}))',
  ].join('\n')
  const wrap = (emps: unknown[]) =>
    JSON.parse(
      execFileSync(PYTHON, ['-c', WRAP, join(SCRIPTS, parser), JSON.stringify(emps), JSON.stringify(row({ prev_codes: ['14600', '15000'] }))], {
        encoding: 'utf8',
      })
        .trim()
        .split('\n')
        .pop() as string,
    )

  // bug caught (#503): the parser's own dry run judged the sheet as one snapshot, so its HTML showed none of the rows the chunked import holds back
  it('its own dry-run report lists the rows the chunked import holds back', () => {
    const MAIN = [
      'import importlib.util, io, contextlib, json, sys, types',
      'from collections import Counter',
      'sys.modules["openpyxl"] = types.SimpleNamespace(load_workbook=None)',
      'spec = importlib.util.spec_from_file_location("parser_under_test", sys.argv[1])',
      'p = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(p)',
      'rows = json.loads(sys.argv[3])',
      'p.load_env = lambda: {"NEXT_PUBLIC_SUPABASE_URL": "http://stub", "SUPABASE_SERVICE_ROLE_KEY": "stub"}',
      'p.http_get_all = lambda url, key, path: []',
      'p.http_get = lambda url, key, path: [{"guard_code": "90000", "full_name": "Tavolo, Quenti V."}] if "offset=0" in path else []',
      'p.DetachmentResolver = lambda dets: types.SimpleNamespace(matched_exact=0, matched_strip=0, matched_alias=0, matched_redirect=0, none_or_blank=0, unmatched=Counter())',
      'p.load_rows = lambda resolver: rows',
      'p.dedupe = lambda raw: (raw, [], [], [])',
      'p.drop_codeless_shadow_rows = lambda rows: []',
      'p.suppress_app_reassigned_detachments = lambda rows, url, key: []',
      'p.suppress_stale_exit_dates = lambda rows, url, key: []',
      'p.list_unconfirmed_alias_moves = lambda rows, dets, url, key: []',
      'p._row_to_json = lambda row: row',
      'p.call_rpc = lambda url, key, payload, apply, export_day=None: {}',
      'sys.argv = ["parser", "--sheet", sys.argv[2]]',
      'with contextlib.redirect_stdout(io.StringIO()):',
      '    code = p.main()',
      'assert code == 0',
    ].join('\n')
    const dir = mkdtempSync(join(tmpdir(), 'reseed-parser-'))
    try {
      const sheet = join(dir, '2026-12-15-guards.xlsx')
      writeFileSync(sheet, 'synthetic sheet bytes')
      const rows = ['80000', '70000'].map((guard_code) => row({ guard_code, name: TAVOLO, prev_codes: ['90000'] }))
      execFileSync(PYTHON, ['-c', MAIN, join(SCRIPTS, parser), sheet, JSON.stringify(rows)], { encoding: 'utf8' })
      const html = readFileSync(join(dir, '2026-12-15-guard-roster-reseed-deliverable-dryrun.html'), 'utf8')
      expect(html).toContain('2 row(s) held back: rows of the sheet name the same previous code')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('prints that a prev-code drop matched through the Previous Guard Code', () => {
    const r = wrap([{ guard_code: '14600', full_name: TAVOLO }])
    expect(r.kept).toBe(0)
    expect(r.out).toContain('its previous code 14600 belongs to a different employee')
    expect(r.out).not.toContain('Tavolo') // bug caught: the drop line naming the other employee
  })

  it('a nameless holder of the highest prev code wins the match, so the row is kept', () => {
    const r = wrap([
      { guard_code: '14600', full_name: TAVOLO },
      { guard_code: '15000', full_name: null },
    ])
    expect(r.kept).toBe(1)
    expect(r.dropped).toEqual([])
  })
})

// Issue #1828: the guard must also see code holders the SAME sheet creates in an earlier chunk. A multi-row
// driver for `drop_chunked_name_code_conflicts`, the chunk-aware simulation of the RPC cascade (each chunk is
// matched against the table as the earlier chunks left it). Names are synthetic ("Tavolo"/"Morvel" are the issue's).
const MULTI = [
  'import json, sys',
  'sys.path.insert(0, sys.argv[1])',
  'import reseed_name_code_guard as g',
  'from detachment_aliases import match_employee',
  'case = json.loads(sys.argv[2])',
  'rows = case["rows"]',
  'kept_in = [dict(r) for r in rows]',
  'dropped = g.drop_chunked_name_code_conflicts(rows, case["names"], case["chunk"], case.get("all_names"))',
  'old_rows = [dict(r) for r in kept_in]',
  'old = g.drop_name_code_conflicts(old_rows, case["names"])',
  'print(json.dumps({"dropped": dropped, "kept": [r["guard_code"] for r in rows],',
  '                  "old_dropped": old, "old_kept": [r["guard_code"] for r in old_rows]}))',
].join('\n')

type Multi = {
  dropped: Array<Record<string, string | null>>
  kept: string[]
  old_dropped: Array<Record<string, string | null>>
  old_kept: string[]
}

function runChunks(
  rows: Array<Record<string, unknown>>,
  names: Record<string, string>,
  chunk: number,
  allNames?: string[],
): Multi {
  const out = execFileSync(
    PYTHON,
    ['-c', MULTI, SCRIPTS, JSON.stringify({ rows, names, chunk, all_names: allNames })],
    { encoding: 'utf8' },
  )
  return JSON.parse(out.trim().split('\n').pop() as string)
}

const P = (over: Record<string, unknown> = {}) => ({
  guard_code: '14600',
  name: TAVOLO,
  status: 'on_duty',
  prev_codes: [],
  ...over,
})
const Q = (over: Record<string, unknown> = {}) => ({
  guard_code: '20001',
  name: SHEET,
  status: 'on_duty',
  prev_codes: ['14600'],
  ...over,
})

describe('drop_chunked_name_code_conflicts simulates the chunked run (#1828)', () => {
  it('the #1828 schedule: P in chunk 1 creates 14600, Q in chunk 2 reaches it through its previous code -> Q dropped prev_code_sheet', () => {
    const r = runChunks([P(), Q()], {}, 1)
    expect(r.kept).toEqual(['14600'])
    expect(r.dropped).toHaveLength(1)
    expect(r.dropped[0]).toMatchObject({
      guard_code: '20001',
      sheet_name: SHEET,
      db_name: TAVOLO,
      matched_code: '14600',
      matched_by: 'prev_code_sheet',
    })
  })

  it('the same two rows in ONE chunk: the RPC matches the chunk against the pre-chunk state, so both are kept', () => {
    const r = runChunks([P(), Q()], {}, 2)
    expect(r.dropped).toEqual([])
    expect(r.kept).toEqual(['14600', '20001'])
  })

  it('Q BEFORE P (Q in chunk 1): nobody holds 14600 yet, both kept', () => {
    const r = runChunks([Q(), P()], {}, 1)
    expect(r.dropped).toEqual([])
    expect(r.kept).toEqual(['20001', '14600'])
  })

  it('Codex counterexample A: the DB holds 90000 = same person as Q, so the text-order winner is 90000 and Q is kept', () => {
    const r = runChunks([P(), Q({ prev_codes: ['90000', '14600'] })], { '90000': SHEET }, 1)
    expect(r.dropped).toEqual([])
    expect(r.kept).toEqual(['14600', '20001'])
  })

  it('Codex counterexample B: P matches BY NAME (its code is unheld), the DB keeps 11111, so nobody holds 14600 and Q is kept', () => {
    const r = runChunks([P(), Q()], { '11111': TAVOLO }, 1)
    expect(r.dropped).toEqual([])
    expect(r.kept).toEqual(['14600', '20001'])
  })

  it('B with a CODELESS DB employee of that name: all_names carries it, so P still name-matches and creates no holder', () => {
    const r = runChunks([P(), Q()], {}, 1, [TAVOLO])
    expect(r.dropped).toEqual([])
  })

  it('a code bump: P (14600, prev 14000 held by the same person) re-codes the employee, and Q naming 14000 is still judged against them (#504)', () => {
    const r = runChunks([P({ prev_codes: ['14000'] }), Q({ prev_codes: ['14000'] })], { '14000': TAVOLO }, 1)
    expect(r.kept).toEqual(['14600'])
    expect(r.dropped.map((d) => [d.guard_code, d.matched_by, d.matched_code])).toEqual([['20001', 'prev_code', '14000']])
  })

  it('the same bump: Q reaching the NEW code 14600 through its previous code is dropped prev_code_sheet', () => {
    const r = runChunks([P({ prev_codes: ['14000'] }), Q()], { '14000': TAVOLO }, 1)
    expect(r.dropped).toHaveLength(1)
    expect(r.dropped[0]).toMatchObject({ matched_code: '14600', matched_by: 'prev_code_sheet', db_name: TAVOLO })
  })

  it('a direct row later in the SAME chunk does not undo a previous-code re-code (#478)', () => {
    // 80000 (prev 90000) and 90000 (direct) both match the DB employee; only the prev-code match writes guard_code.
    const bump = P({ guard_code: '80000', prev_codes: ['90000'] })
    const direct = P({ guard_code: '90000' })
    const r = runChunks([bump, direct, Q({ prev_codes: ['80000'] })], { '90000': TAVOLO }, 2)
    expect(r.kept).toEqual(['80000', '90000'])
    expect(r.dropped).toHaveLength(1)
    expect(r.dropped[0]).toMatchObject({ matched_code: '80000', matched_by: 'prev_code_sheet', db_name: TAVOLO })
  })

  it('two rows of one chunk reaching one employee by previous code are both held back, so the employee keeps its code (#487)', () => {
    // The RPC's UPDATE would apply either row's code, so neither is sent. In the next chunk the employee is still under 90000.
    const a = P({ guard_code: '80000', prev_codes: ['90000'] })
    const b = P({ guard_code: '70000', prev_codes: ['90000'] })
    const q = Q({ prev_codes: ['80000'] })
    const q2 = Q({ guard_code: '20002', prev_codes: ['90000'] })
    // Two kept rows fill chunk 1, so Q and Q2 are judged against the index AFTER that chunk's effects.
    const fill = [P({ guard_code: '30000', name: 'Gamma, Three' }), P({ guard_code: '40000', name: 'Delta, Four' })]
    const r = runChunks([a, b, ...fill, q, q2], { '90000': TAVOLO }, 2)
    expect(r.kept).toEqual(['30000', '40000'])
    expect(r.dropped.map((d) => [d.guard_code, d.matched_by, d.matched_code])).toEqual([
      ['80000', 'prev_code_shared', '90000'],
      ['70000', 'prev_code_shared', '90000'],
      ['20001', 'prev_code_sheet', '80000'], // the code a held-back row would have given, and another person's name
      ['20002', 'prev_code', '90000'],
    ])
    expect(r.dropped[0]).toMatchObject({ sheet_name: TAVOLO, db_name: TAVOLO, status: 'on_duty' })
  })

  it('held-back rows free their chunk slots, and a third sharing row that slides in is held back too (#487)', () => {
    // Chunk size 2: P and Q end up in the SAME chunk (so Q is kept) only if none of the three sharing rows takes a slot.
    const [a, b, c] = ['80000', '70000', '60000'].map((code) => P({ guard_code: code, prev_codes: ['90000'] }))
    // P has its own name, so it really creates 14600: a Q in a later chunk would be dropped.
    const r = runChunks([a, b, P({ name: 'Delta, Four' }), c, Q()], { '90000': TAVOLO }, 2)
    expect(r.kept).toEqual(['14600', '20001'])
    expect(r.dropped.map((d) => [d.guard_code, d.matched_by])).toEqual([
      ['80000', 'prev_code_shared'],
      ['70000', 'prev_code_shared'],
      ['60000', 'prev_code_shared'],
    ])
  })

  // bug caught (#504): the pair held back only when both rows sat in one chunk; in different chunks the first re-coded the employee and the second,
  // finding nobody under that previous code, was sent and updated the same employee by name or inserted a second one
  it('two rows naming one previous code are both held back wherever they sit, for every chunk size (#504)', () => {
    const [a, b] = ['80000', '70000'].map((code) => P({ guard_code: code, prev_codes: ['90000'] }))
    const fill = P({ guard_code: '30000', name: 'Gamma, Three' })
    for (const chunk of [1, 2, 1000]) {
      const r = runChunks([a, fill, b], { '90000': TAVOLO }, chunk)
      expect(r.kept).toEqual(['30000'])
      expect(r.dropped.map((d) => [d.guard_code, d.matched_by, d.matched_code])).toEqual([
        ['80000', 'prev_code_shared', '90000'],
        ['70000', 'prev_code_shared', '90000'],
      ])
    }
    // the same for an employee an earlier chunk of this sheet inserts
    const [c, d] = ['20001', '20002'].map((code) => P({ guard_code: code, prev_codes: ['14600'] }))
    const r = runChunks([P(), c, fill, d], {}, 1)
    expect(r.kept).toEqual(['14600', '30000'])
    expect(r.dropped.map((x) => [x.guard_code, x.matched_by])).toEqual([
      ['20001', 'prev_code_shared'],
      ['20002', 'prev_code_shared'],
    ])
  })

  // bug caught: holding a row back also removes the code it would have given the guard, so a row naming THAT code finds nobody and is
  // inserted as a second employee
  it('a row that chains onto a held-back row is held back too, transitively, for every row order and chunk size', () => {
    const akin = 'Tavolo, Quenti'
    const a = P({ guard_code: '80000', name: akin, prev_codes: ['90000'] })
    const chained = P({ guard_code: '70000', name: akin, prev_codes: ['80000'] })
    const b = P({ guard_code: '60000', prev_codes: ['90000'] })
    const further = P({ guard_code: '50000', name: akin, prev_codes: ['70000'] })
    const stranger = Q({ prev_codes: ['80000'] })
    for (const rows of [[a, chained, b], [chained, a, b], [further, stranger, chained, a, b]]) {
      for (const chunk of [1, 2, 1000]) {
        const r = runChunks(rows, { '90000': TAVOLO }, chunk)
        expect(r.kept).toEqual([])
        expect(r.dropped.map((d) => [d.guard_code, d.matched_by, d.matched_code]).sort()).toEqual(
          rows
            .map((row) => [row.guard_code, row === stranger ? 'prev_code_sheet' : 'prev_code_shared', (row.prev_codes as string[])[0]])
            .sort(),
        )
      }
    }
  })

  // bug caught (#504): a row naming a code an earlier chunk re-coded away is sent unchecked when its name is another person's
  it('a later row naming a re-coded-away code under an unrelated name is dropped as prev_code, the first row is still sent (#504)', () => {
    for (const chunk of [1, 1000]) {
      const r = runChunks([P({ guard_code: '80000', prev_codes: ['90000'] }), Q({ prev_codes: ['90000'] })], { '90000': TAVOLO }, chunk)
      expect(r.kept).toEqual(['80000'])
      expect(r.dropped).toHaveLength(1)
      expect(r.dropped[0]).toMatchObject({ guard_code: '20001', matched_by: 'prev_code', matched_code: '90000', db_name: TAVOLO })
    }
  })

  // bugs caught: remembering re-coded codes holds back (or drops) a legitimate row: the new holder of the old code, a row matched by its own code, two
  // rows about two employees, or a chain where the second row names the code the first one gave the guard (holding it would leave the other to insert)
  it('no false hold after a re-code: new holder, direct match, two different previous codes, a chain (#504)', () => {
    const bump = P({ guard_code: '80000', prev_codes: ['90000'] })
    const db = { '90000': TAVOLO, '14000': 'Delta, Four', '50000': 'Gamma, Three' }
    const newHolder = Q({ guard_code: '90000', prev_codes: [] })
    const direct = P({ guard_code: '14000', name: 'Delta, Four', prev_codes: ['90000'] })
    const other = P({ guard_code: '60000', name: 'Gamma, Three', prev_codes: ['50000'] })
    const chain = P({ guard_code: '70000', prev_codes: ['80000'] })
    for (const later of [newHolder, direct, other, chain]) {
      const r = runChunks([bump, later], db, 1)
      expect(r.dropped).toEqual([])
      expect(r.kept).toEqual(['80000', later.guard_code])
    }
  })

  it('a sheet holder re-coded in the simulation keeps its DB name (the RPC writes no full_name)', () => {
    const r = runChunks([P({ prev_codes: ['14000'], name: 'Zzzzzzzzz, Yyyyyyyy' }), Q()], { '14000': TAVOLO }, 1)
    expect(r.dropped[0]).toMatchObject({ db_name: TAVOLO })
  })

  it('a name akin to the holder (a one-letter typo) is kept', () => {
    const r = runChunks([P(), Q({ name: 'Tavole, Quenti V.' })], {}, 1)
    expect(r.dropped).toEqual([])
  })

  it('a DROPPED P creates no holder, so Q is kept', () => {
    // P (15000, prev 14600) hits the unrelated DB holder of 14600 and is dropped; Q names P's code as a prev code.
    const p = P({ guard_code: '15000', prev_codes: ['14600'] })
    const q = Q({ prev_codes: ['15000'] })
    const r = runChunks([p, q], { '14600': 'Zuniga, Marcos Q.' }, 1)
    expect(r.dropped).toHaveLength(1)
    expect(r.dropped[0]).toMatchObject({ guard_code: '15000', matched_by: 'prev_code' })
    expect(r.kept).toEqual(['20001'])
  })

  it('a dropped row does not use up a chunk slot: chunks fill with KEPT rows, as the runner slices the payload', () => {
    // chunk size 1: rows are [bad, P, Q]. bad is dropped, so P is chunk 1 and Q is chunk 2 -> Q sees P's holder.
    const bad = { guard_code: '12345', name: 'Nobody, Wrong', status: 'on_duty', prev_codes: [] }
    const r = runChunks([bad, P(), Q()], { '12345': 'Different, Person X.' }, 1)
    expect(r.dropped.map((d) => d.guard_code)).toEqual(['12345', '20001'])
    expect(r.dropped[1]).toMatchObject({ matched_by: 'prev_code_sheet' })
  })

  it('codes of different lengths use TEXT order (9999 beats 10000), like the SQL ORDER BY guard_code DESC', () => {
    // DB: 9999 = Q's person, 10000 = someone else. Text-max is '9999' -> same person -> kept (numeric max would drop).
    const q = Q({ prev_codes: ['9999', '10000'] })
    const db = runChunks([q], { '9999': SHEET, '10000': TAVOLO }, 1)
    expect(db.dropped).toEqual([])
    // the single-row evaluator agrees
    expect(db.old_dropped).toEqual([])
    // and the simulation: P creates 9999 in chunk 1, the DB holds 10000 = Q's person -> 9999 wins, held by Tavolo -> dropped
    const p = P({ guard_code: '9999' })
    const sim = runChunks([p, q], { '10000': SHEET }, 1)
    expect(sim.dropped).toHaveLength(1)
    expect(sim.dropped[0]).toMatchObject({ matched_code: '9999', matched_by: 'prev_code_sheet' })
  })

  it('chunk 1 alone is today\'s DB pass: with one chunk the result equals drop_name_code_conflicts, existing cases included', () => {
    const cases: Array<[Array<Record<string, unknown>>, Record<string, string>]> = [
      [[Q()], { '14600': TAVOLO }],
      [[Q()], { '14600': SHEET }],
      [[Q({ guard_code: '14600', prev_codes: [] })], { '14600': TAVOLO }],
      [[Q({ prev_codes: ['14600', '15000'] })], { '14600': TAVOLO, '15000': SHEET }],
      [[Q({ prev_codes: ['14600', '15000'] })], { '14600': TAVOLO, '15000': '' }],
      [[Q({ guard_code: null, prev_codes: [] }), P()], { '14600': 'Different, Person X.' }],
    ]
    for (const [rows, names] of cases) {
      const r = runChunks(rows, names, 1000)
      expect(r.dropped).toEqual(r.old_dropped)
      expect(r.kept).toEqual(r.old_kept)
    }
  })

  it('the module self-test (now with the chunked cases) passes', () => {
    const out = execFileSync(PYTHON, [join(SCRIPTS, 'reseed_name_code_guard.py')], { encoding: 'utf8' })
    expect(out).toContain('self-test OK')
  })
})
