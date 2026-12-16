// The "moves through unconfirmed aliases" listing (PR #1800): scripts/detachment_aliases.py names every
// active guard an UNCONFIRMED alias would move, so it cannot hide inside the RPC's detach_moved count.
// Its pure logic is checked by that module's own `--offline` self-test (RPC match cascade, stale-exit
// status, inserts); these tests keep that self-test running in CI and pin what it cannot see: the call
// ORDER in both entry points and the report's "not computed" rendering. Python needs only the standard
// library (openpyxl, the parser's one third-party import, is stubbed).
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const SCRIPTS = join(__dirname, '..')
// Same interpreter note as reseed-apply-path.test.ts: a PATH `python3` can be a dead 2017 3.5.
const PYTHON = existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3'

function newest(prefix: string): string {
  const re = new RegExp(`^${prefix}(\\d{4}_\\d{2}_\\d{2})\\.py$`)
  const hits = readdirSync(SCRIPTS).filter((f) => re.test(f)).sort()
  if (hits.length === 0) throw new Error(`no ${prefix}*.py in scripts/`)
  return hits[hits.length - 1]
}

const parser = newest('reseed_employees_from_xls_')
const runner = newest('reseed_run_chunked_')

describe('detachment_aliases.py — unconfirmed-alias listing', () => {
  it('passes its own offline self-test', () => {
    const out = execFileSync(PYTHON, [join(SCRIPTS, 'detachment_aliases.py'), '--offline'], { encoding: 'utf8' })
    expect(out).toContain('offline self-test: 0 failure(s).')
  })
})

describe('unconfirmed-alias listing — wiring in the newest round', () => {
  // R2-B1: the listing reads each row's FINAL status, so it must run after the stale-exit sweep.
  it.each([
    [parser, 'suppress_stale_exit_dates(rows', 'list_unconfirmed_alias_moves(rows'],
    [runner, 'r.suppress_stale_exit_dates(rows', 'r.list_unconfirmed_alias_moves(rows'],
  ])('%s lists AFTER suppress_stale_exit_dates', (file, stale, listing) => {
    const src = readFileSync(join(SCRIPTS, file), 'utf8')
    const mainAt = src.indexOf('\ndef main(')
    expect(mainAt).toBeGreaterThan(-1)
    const body = src.slice(mainAt)
    const s = body.indexOf(stale)
    const l = body.indexOf(listing)
    expect(s, `${file} lost the stale-exit sweep`).toBeGreaterThan(-1)
    expect(l, `${file} lost the unconfirmed-alias listing`).toBeGreaterThan(-1)
    expect(l).toBeGreaterThan(s)
  })
})

describe('unconfirmed-alias listing — the newest parser', () => {
  const DRIVER = [
    'import contextlib, importlib.util, io, json, sys, types',
    'from pathlib import Path',
    'sys.modules["openpyxl"] = types.SimpleNamespace(load_workbook=None)',
    'spec = importlib.util.spec_from_file_location("parser_under_test", sys.argv[1])',
    'p = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(p)',
    'p.XLSX_PATH = Path("2026-11-01-guards-profiling-recomputed.xlsx")',
    'out = {}',
    '# R2-F1: None = not computed; an empty list is a real "none found".',
    'out["not_computed"] = p.render_unconfirmed_moves(None)',
    'out["empty"] = p.render_unconfirmed_moves([])',
    'out["one"] = p.render_unconfirmed_moves([{"guard_code": "G1", "name": "A", "kind": "new guard",',
    '                                          "from_detachment": "(none)", "to_detachment": "T"}])',
    'import inspect',
    'out["write_report_default"] = repr(inspect.signature(p.write_report).parameters["unconfirmed_moves"].default)',
    '# R2-B2: the employee index orders by created_at,id only when asked; the default stays order=id.',
    'seen = []',
    'def http_get(url, key, path):',
    '    seen.append(path)',
    '    return []',
    'p.http_get = http_get',
    'p.fetch_employee_index("u", "k")',
    'p.fetch_employee_index("u", "k", rpc_order=True)',
    'out["paths"] = seen',
    '# R7-S2: two codeless rows share a name; only the SECOND one is moved, so the warning must name the second row.',
    'key = sorted(p.UNCONFIRMED_ALIAS_KEYS)[0]',
    'p.fetch_employee_index = lambda url, key, rpc_order=False: ({}, {"same, name": {"detachment_id": "D1", "status": "on_duty"}})',
    'def r(sheet_row, det):',
    '    return {"guard_code": "", "name": "Same, Name", "status": "on_duty", "_alias_key": key, "detachment_id": det, "_sheet_row": sheet_row}',
    'buf = io.StringIO()',
    'with contextlib.redirect_stdout(buf):',
    '    moves = p.list_unconfirmed_alias_moves([r(5, "D1"), r(9, "D2")], [{"id": "D1", "name": "One"}, {"id": "D2", "name": "Two"}], "u", "k")',
    'out["move_rows"] = [m["sheet_row"] for m in moves]',
    'out["move_console"] = buf.getvalue()',
    'print(json.dumps(out))',
  ].join('\n')
  const out = JSON.parse(
    execFileSync(PYTHON, ['-c', DRIVER, join(SCRIPTS, parser)], { encoding: 'utf8' }),
  ) as Record<string, string | string[] | number[]>

  it('write_report defaults the listing to None, and None renders "not computed", not "None"', () => {
    expect(out.write_report_default).toBe('None')
    expect(out.not_computed).toContain('Not computed in this report')
    expect(out.not_computed).not.toContain('None —')
  })

  it('an empty listing still renders the affirmative "None" line; a real one is open and shows the row', () => {
    expect(out.empty).toContain('None — no active guard was moved through an unconfirmed alias.')
    expect(out.empty).toContain('0 active guard(s)')
    expect(out.one).toContain('<details open>')
    expect(out.one).toContain('new guard')
  })

  // bug caught: the warning tagged the FIRST same-name row, so with names off the console HR checked the wrong sheet row
  it('a move is tagged with the row that qualified, not an earlier row with the same code and name', () => {
    expect(out.move_rows).toEqual([9])
    expect(out.move_console).toContain('sheet row 9')
    expect(out.move_console).not.toContain('sheet row 5')
    expect(out.move_console).not.toContain('Same, Name')
  })

  it('fetch_employee_index keeps order=id by default and orders by created_at,id for the RPC cascade', () => {
    const [def, rpc] = out.paths as string[]
    expect(def).toContain('&order=id&')
    expect(rpc).toContain('&order=created_at,id&')
    expect(def).toContain('created_at')
  })
})
