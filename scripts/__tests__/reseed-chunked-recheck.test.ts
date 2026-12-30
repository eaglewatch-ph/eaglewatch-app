// Issue #1828, layer 2: between applied chunks the chunked runner re-reads the employees (guard_code,
// full_name) and re-runs the wrong-person guard on the NEXT chunk's rows, so a holder another writer (or an
// effect the simulation got wrong) put in place after the pre-run pass is caught before the chunk is sent.
// Drives the runner's `apply_chunks` with `http_get` and `call_rpc` stubbed in memory: Python stdlib only,
// openpyxl stubbed, no network, no Supabase. Names are synthetic ("Tavolo"/"Morvel" are the issue's).
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SCRIPTS = join(__dirname, '..')
const PYTHON = existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3'

const runner = 'reseed_run_chunked.py'

// Runs the runner's real main() with every other step stubbed: the sheet parse, the DB-reading guards that are not
// under test, the import-run wrapper and the stale-leave sweep. Only `http_get` (the employees read, in pages) and
// `call_rpc` (the chunk) are observed; the pre-run guard and the chunk loop are the real code.
const DRIVER = [
  'import contextlib, importlib.util, io, json, sys, types',
  'from pathlib import Path',
  'sys.modules["openpyxl"] = types.SimpleNamespace(load_workbook=None)',
  'sys.path.insert(0, sys.argv[2])',
  'spec = importlib.util.spec_from_file_location("runner_under_test", sys.argv[1])',
  'm = importlib.util.module_from_spec(spec)',
  'spec.loader.exec_module(m)',
  'case = json.loads(sys.argv[3])',
  'reads = case["db_reads"]',
  'calls = {"get": 0, "rpc": [], "prev": [], "det": [], "det_reads": 0, "touch": 0, "sweep": [], "probe": 0, "rpc_days": [], "run_days": [], "read_only": [], "detail_reads": []}',
  'chunk_results = case.get("chunk_results") or []',
  'def http_get(url, key, path):',
  '    # the match index (fetch_employee_index) is served apart from the wrong-person guard\'s employees reads',
  '    if path.startswith("employees?select=id,guard_code,full_name,detachment_id"):',
  '        return case.get("index", [])',
  '    if "offset=0" not in path:',
  '        return []',
  '    i = min(calls["get"], len(reads) - 1)',
  '    calls["get"] += 1',
  '    return reads[i]',
  '# another export lands on the same path while the sheet is read ("parse") or while a chunk is sent ("send")',
  'def replace_sheet(at):',
  '    if case.get("replace_sheet") == at:',
  '        Path(case["sheet"]).write_text("another export of the same day")',
  'def call_rpc(url, key, batch, apply, export_day=None, import_run_id=None):',
  '    replace_sheet("send")',
  '    calls["rpc_days"].append(export_day)',
  '    if not apply:',
  '        calls["read_only"].append([b["guard_code"] for b in batch])',
  '    # the read-only question an apply asks before its first write is counted apart: calls["rpc"] stays the chunks the run itself sends',
  '    if case["apply"] and not apply:',
  '        calls["probe"] += 1',
  '    else:',
  '        calls["rpc"].append([b["guard_code"] for b in batch])',
  '        calls["prev"].append([b.get("prev_codes") for b in batch])',
  '        calls["det"].append([b.get("detachment_id") for b in batch])',
  '    if apply and case.get("stop_at") == "send":',
  '        raise RuntimeError("stubbed stop")',
  '    res = {"match": {"direct": len(batch)}}',
  '    if not case.get("old_rpc"):',
  '        res["app_status_kept"] = {"guards": 0}',
  '    if len(calls["rpc"]) <= len(chunk_results) and not (case["apply"] and not apply):',
  '        extra = chunk_results[len(calls["rpc"]) - 1]',
  '        res["licence_blocked_on_duty"] = extra.get("licence", [])',
  '        res["licence_blocked_total"] = len(extra.get("licence", []))',
  '        res["samples"] = {"app_status_kept": extra.get("kept", []), "protected": extra.get("protected_sample", [])}',
  '        for k in ("changes", "protected_by_confirmation"):',
  '            if k in extra:',
  '                res[k] = extra[k]',
  '    # what the import would write for a read-only question: per field, the guards of the batch it would change',
  '    if not apply and case.get("answers") is not None:',
  '        res["changes"] = {f: sum(case["answers"].get(c, {}).get(f, 0) for c in {b["guard_code"] for b in batch}) for f in ("contact_number", "civil_status")}',
  '    # the change count as the import makes it: the last row of a guard wins, compared with what the app holds by text',
  '    if not apply and case.get("app_cells") is not None:',
  '        last = {b["guard_code"]: b for b in batch}',
  '        res["changes"] = {f: sum(bool(b.get(f)) and b.get(f) != case["app_cells"][c].get(f) for c, b in last.items()) for f in ("contact_number", "civil_status")}',
  '    return res',
  'def touch(url, key, run_id):',
  '    calls["touch"] += 1',
  '@contextlib.contextmanager',
  'def tracked(url, key, apply, export_day=None, accept_run_id=None):',
  '    calls["run_days"].append(export_day)',
  '    if case.get("stop_at") == "open":',
  '        raise RuntimeError("stubbed stop")',
  '    print("<run opened>")',
  '    if case.get("stop_at") == "lock":',
  '        import os',
  '        os.chmod(os.path.dirname(case["sheet"]), 0o500)',
  '    yield 7',
  'r = m.r',
  'r.http_get = http_get',
  'r.call_rpc = call_rpc',
  'r.load_env = lambda: {"NEXT_PUBLIC_SUPABASE_URL": "http://stub", "SUPABASE_SERVICE_ROLE_KEY": "stub"}',
  'import urllib.error',
  'def _http_error(code, body):',
  '    return urllib.error.HTTPError("http://stub", code, "x", {}, io.BytesIO(body.encode()))',
  '# what the run-table read can raise: transient problems, the short read of http_get_all, and PostgREST / Postgres "no such table or column" answers',
  'runs_errors = {',
  '    "urlerror": lambda: urllib.error.URLError("connection refused"),',
  '    "timeout": lambda: TimeoutError("timed out"),',
  '    "short_read": lambda: RuntimeError("short read: got 1000 of 1500 rows"),',
  '    "http_503": lambda: _http_error(503, "{\\"message\\":\\"upstream unavailable\\"}"),',
  '    "http_503_codelike": lambda: _http_error(503, "upstream error, request 427031 did not complete"),',
  '    "missing_table": lambda: _http_error(404, "{\\"code\\":\\"PGRST205\\",\\"message\\":\\"Could not find the table in the schema cache\\"}"),',
  '    "missing_column": lambda: _http_error(400, "{\\"code\\":\\"42703\\",\\"message\\":\\"column roster_import_runs.covered_through does not exist\\"}"),',
  '}',
  'def http_get_all(url, key, path, **kw):',
  '    if path.startswith("detachments"):',
  '        # the stores read: the first is the pre-run one, each later one is a per-chunk re-read (the last list repeats)',
  '        dr = case.get("det_reads") or [[]]',
  '        calls["det_reads"] += 1',
  '        return dr[min(calls["det_reads"] - 1, len(dr) - 1)]',
  '    # the name preflight read: the rows carry the placeholder flag and the guard code, so the runner (not the stub) decides which employees count',
  '    if path.startswith("roster_import_runs"):',
  '        if case.get("runs_error"):',
  '            raise runs_errors[case["runs_error"]]()',
  '        return case.get("runs", [])',
  '    for prefix, table in (("employees?select=id,guard_code,user_id", "employees"), ("accessibility_reports?", "reports"), ("employee_contact_confirmations?", "confirmations")):',
  '        if path.startswith(prefix):',
  '            calls["detail_reads"].append(table)',
  '            if case.get("detail_error") == table:',
  '                raise RuntimeError("boom 09000000001")',
  '            return case.get("details", {}).get(table, [])',
  '    return [{"id": e.get("id"), "full_name": e["full_name"], "is_placeholder": e.get("is_placeholder", False), "guard_code": e.get("guard_code"), "previous_guard_codes": e.get("previous_guard_codes", [])} for e in case.get("employees", [])]',
  'r.http_get_all = http_get_all',
  'r.DetachmentResolver = lambda dets: types.SimpleNamespace(matched_exact=0, matched_strip=0, matched_alias=0,',
  '    matched_redirect=0, none_or_blank=0, unmatched={})',
  'r.load_rows = lambda resolver: replace_sheet("parse") or case["rows"]',
  'if not case.get("real_dedupe"):',
  '    r.dedupe = lambda rows, code_owner=None, current_codes=None: (rows, [], [], [])',
  'r.drop_codeless_shadow_rows = lambda rows: []',
  'r.suppress_app_reassigned_detachments = lambda rows, url, key: case.get("app_reassigns", [])',
  'r.suppress_stale_exit_dates = lambda rows, url, key: []',
  'r.list_unconfirmed_alias_moves = lambda rows, dets, url, key: []',
  'm.require_sheet = lambda arg: Path(arg)',
  'm.import_run.tracked_import_run = tracked',
  '# the runner measures the live-import window against the run day: pin it so the fixed synthetic sheet dates never go stale',
  'today_calls = {"n": 0}',
  'def today_pht():',
  '    today_calls["n"] += 1',
  '    # a Manila day that ends while the retry list reads and asks',
  '    if case.get("today_after_scan") and calls["detail_reads"]:',
  '        return __import__("datetime").date.fromisoformat(case["today_after_scan"])',
  '    later = case.get("today_later")',
  '    return __import__("datetime").date.fromisoformat(later if later and today_calls["n"] > 1 else case["today"])',
  'm.import_run.today_pht = today_pht',
  'm.import_run.touch_roster_import_run = touch',
  'm.run_stale_leave_sweep = lambda url, key, apply: calls["sweep"].append([url, key, apply])',
  'sys.argv = ["runner", "--sheet", case["sheet"], "--chunk", str(case["chunk"])] + (["--apply"] if case["apply"] else []) + (["--accept-run", str(case["accept_run"])] if case.get("accept_run") else [])',
  'buf, errbuf = io.StringIO(), io.StringIO()',
  'with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(errbuf):',
  '    try:',
  '        code = m.main()',
  '    except RuntimeError as e:',
  '        if str(e) != "stubbed stop" and not isinstance(e, m.import_run.ImportRunError):',
  '            raise',
  '        print(e, file=sys.stderr)',
  '        code = 1',
  'print(json.dumps({"code": code, "calls": calls, "out": buf.getvalue(), "err": errbuf.getvalue()}))',
].join('\n')

type Out = {
  code: number
  calls: { get: number; rpc: string[][]; prev: string[][][]; det: Array<Array<string | null>>; det_reads: number; touch: number; sweep: Array<[string, string, boolean]>; probe: number; rpc_days: string[]; run_days: string[]; read_only: string[][]; detail_reads: string[] }
  out: string
  err: string
}

// the runner reads the export day from the sheet's name, so the stubbed sheet carries a fixed synthetic one
const EXPORT_DAY = '2026-12-15'
const RUN_DAY = '2026-12-18' // the pinned "today in Manila" of the stubbed runs
const summaryCount = (out: string) =>
  Number(/name\/code conflicts dropped \(code belongs to a different person\): (\d+)/.exec(out)![1])
const dropped = (out: string) => out.split('\n').filter((l) => l.includes(': names differ - '))

const TAVOLO = 'Tavolo, Quenti V.'
const SHEET = 'Morvel, Brisa P.'
const emp = (guard_code: string, full_name: string) => ({ guard_code, full_name })
const row = (guard_code: string, name: string, prev_codes: string[] = [], _sheet_row = 2) => ({
  guard_code,
  name,
  status: 'on_duty',
  prev_codes,
  _sheet_row,
})
const A = () => row('10000', 'Alpha, One')
const Q = () => row('20001', SHEET, ['14600'], 7)
const R = () => row('30000', 'Gamma, Three')

function run(
  rows: Array<Record<string, unknown>>,
  dbReads: Array<Array<Record<string, string>>>,
  apply: boolean,
  chunk = 1,
  employees: Array<{ id?: string; full_name: string; is_placeholder?: boolean; guard_code?: string; previous_guard_codes?: string[] }> = [],
  appReassigns: Array<Record<string, string>> = [],
  oldRpc = false,
  expectCode = 0,
  chunkResults: Array<{ licence?: Array<Record<string, string | null>>; kept?: Array<Record<string, string | null>>; changes?: Record<string, number>; protected_by_confirmation?: Record<string, number>; protected_sample?: Array<Record<string, string>> }> = [],
  detReads: Array<Array<{ id: string }>> = [],
  realDedupe = false,
  sheetDay = EXPORT_DAY,
  extra: Record<string, unknown> = {},
): Out {
  const sheet = join('/nonexistent', `${sheetDay}-guards.xlsx`)
  const out = execFileSync(
    PYTHON,
    ['-c', DRIVER, join(SCRIPTS, runner), SCRIPTS, JSON.stringify({ rows, db_reads: dbReads, apply, chunk, sheet, employees, app_reassigns: appReassigns, old_rpc: oldRpc, chunk_results: chunkResults, det_reads: detReads, real_dedupe: realDedupe, today: RUN_DAY, ...extra })],
    { encoding: 'utf8' },
  )
  const parsed = JSON.parse(out.trim().split('\n').pop() as string)
  expect(parsed.code).toBe(expectCode)
  return parsed
}

describe('the chunked runner re-checks each later chunk against a fresh DB read (apply only)', () => {
  it('a NEW holder of Q\'s previous code written by another writer after chunk 1: Q is removed from chunk 2 and listed', () => {
    const r = run([A(), Q()], [[], [emp('10000', 'Alpha, One'), emp('14600', TAVOLO)]], true)
    expect(r.calls.rpc).toEqual([['10000']]) // chunk 2 emptied by the drop: no RPC call for it
    expect(r.calls.get).toBe(2) // the pre-run read + ONE re-read (before chunk 2, never before chunk 1)
    expect(dropped(r.out)).toHaveLength(1) // listed, and printed in the run log
    // bug caught: the console naming the person (or the other employee) instead of guard code + sheet row
    expect(dropped(r.out)[0]).toContain('code 20001 (sheet row 7): names differ - its previous code 14600 belongs to a different employee')
    expect(r.out).not.toContain('Tavolo')
    expect(r.out).not.toContain('Morvel')
    expect(r.out).toContain('before chunk 2')
    expect(summaryCount(r.out)).toBe(1) // counted in the summary
    expect(r.out).toContain('batch  2 rows 2-2     skipped')
    expect(r.calls.touch).toBe(1)
  })

  it('a model gap is printed as a constant warning line naming only the code', () => {
    const r = run([A(), Q()], [[], [emp('10000', 'Alpha, One'), emp('14600', TAVOLO)]], true)
    const warn = r.out.split('\n').filter((l) => l.includes('WARNING') && l.includes('simulat'))
    expect(warn).toHaveLength(1)
    expect(warn[0]).toContain('14600')
    expect(warn[0]).not.toContain('Tavolo')
  })

  it('no warning when the re-read agrees with the simulation, and the row is sent', () => {
    const r = run([A(), Q()], [[], [emp('10000', 'Alpha, One')]], true)
    expect(r.calls.rpc).toEqual([['10000'], ['20001']])
    expect(dropped(r.out)).toEqual([])
    expect(summaryCount(r.out)).toBe(0)
    expect(r.out).not.toContain('WARNING')
  })

  it('a dry run never re-reads: http_get is called once, both chunks go to the RPC', () => {
    const r = run([A(), Q()], [[], [emp('14600', TAVOLO)]], false)
    expect(r.calls.get).toBe(1)
    expect(r.calls.rpc).toEqual([['10000'], ['20001']])
    expect(r.calls.touch).toBe(0)
    expect(dropped(r.out)).toEqual([])
    // bug caught: a multi-chunk preview prints `unknown` for phone / civil status with no reason or way out (a dry-run chunk cannot see an earlier one); said next to the counts (twice) and once more before the end
    expect(r.out.split('are not known in a preview split into chunks').length - 1).toBe(3)
  })

  it('an apply prints no preview-counts note', () => {
    expect(run([A(), Q()], [[], [emp('14600', TAVOLO)]], true).out).not.toContain('are not known in a preview split into chunks')
  })

  it('three chunks: one re-read before each later chunk (3 reads in all), the first chunk never', () => {
    const r = run([A(), row('20002', 'Beta, Two'), R()], [[], [emp('10000', 'Alpha, One')], []], true)
    expect(r.calls.get).toBe(3)
    expect(r.calls.rpc).toEqual([['10000'], ['20002'], ['30000']])
  })

  it('a middle chunk emptied by a drop is skipped; the next chunk is still sent', () => {
    const r = run(
      [A(), Q(), R()],
      [[], [emp('10000', 'Alpha, One'), emp('14600', TAVOLO)], [emp('10000', 'Alpha, One'), emp('14600', TAVOLO)]],
      true,
    )
    expect(r.calls.rpc).toEqual([['10000'], ['30000']])
    expect(r.calls.touch).toBe(2)
    expect(dropped(r.out)).toHaveLength(1)
  })

  it('only the offending row leaves a later chunk: its clean neighbour in the same chunk is still sent', () => {
    const r = run([A(), R(), Q(), row('40000', 'Delta, Four')], [[], [emp('14600', TAVOLO)]], true, 2)
    expect(r.calls.rpc).toEqual([['10000', '30000'], ['40000']])
    expect(r.calls.get).toBe(2)
    expect(dropped(r.out)).toHaveLength(1)
  })

  // bug caught: the re-check judging rows one by one, so two rows that reach one employee by the same previous code (held only by the re-read) are
  // both sent and the RPC applies whichever code it picks
  it('holds back both rows of a later chunk that reach one employee by the same previous code, and sends their neighbour (#487)', () => {
    const rows = [
      A(), R(), row('20002', 'Beta, Two'),
      row('80000', TAVOLO, ['90000'], 5), row('70000', 'Tavolo, Quenti', ['90000'], 6), row('40000', 'Delta, Four'),
    ]
    const r = run(rows, [[], [emp('90000', TAVOLO)]], true, 3)
    expect(r.calls.rpc).toEqual([['10000', '30000', '20002'], ['40000']])
    expect(r.out).toContain('HELD BACK 2 row(s) before chunk 2: rows of the sheet name the same previous code.')
    expect(r.out).toContain('code 80000 (sheet row 5): another row of the sheet names the same previous code 90000')
    expect(r.out).toContain('code 70000 (sheet row 6): another row of the sheet names the same previous code 90000')
    expect(r.out).toContain('rows held back (same previous code as another row of the sheet): 2')
    expect(summaryCount(r.out)).toBe(0)
    expect(r.out).not.toContain('Tavolo')

    // bug caught: another person's row naming a held-back code counted as a chained held-back row too, taking one off the shared count
    const named = run(
      [A(), row('80000', TAVOLO, ['90000'], 5), row('70000', 'Tavolo, Quenti', ['90000'], 6), row('20001', SHEET, ['80000'], 7)],
      [[emp('90000', TAVOLO)]], true,
    )
    expect(named.out).toContain('rows held back (same previous code as another row of the sheet): 2')
    expect(named.out).not.toContain('previous code given by a held-back row')
    expect(summaryCount(named.out)).toBe(1)
  })
})

describe('the phone / civil-status figures of a preview split into chunks are unknown, never a number', () => {
  const chunk = {
    changes: { status: 2, civil_status: 0, contact_number: 3 },
    protected_by_confirmation: { contact_number: 1, civil_status: 0, guards: 1 },
    protected_sample: [{ guard_code: '10000' }],
  }
  const figures = (out: string) => out.split('\n').filter((l) => /^ {2}(status|civil_status|contact_number|protected by guard confirmation|e\.g\.)[ :]/.test(l))
  const numbers = (status: number, civil: number, phone: number, guards: number) => [
    `  ${'status'.padEnd(24)} ${status}`,
    `  ${'civil_status'.padEnd(24)} ${civil}`,
    `  ${'contact_number'.padEnd(24)} ${phone}`,
    `  protected by guard confirmation: contact ${guards} · civil status 0 · guard-rows ${guards} (a guard repeated across chunks counts once per chunk)`,
    '  e.g. 10000' + (guards > 1 ? ', 10000' : ''),
  ]

  // bug caught: a split preview printing "0" (the apply then changes one) or a count (nothing is left to change) for figures it cannot know
  it('a split dry run prints unknown for the two fields and the protected figures, lists no example codes, and keeps the other numbers', () => {
    const r = run([A(), R()], [[]], false, 1, [], [], false, 0, [chunk, chunk])
    expect(figures(r.out)).toEqual([
      `  ${'status'.padEnd(24)} 4`,
      `  ${'civil_status'.padEnd(24)} unknown`,
      `  ${'contact_number'.padEnd(24)} unknown`,
      '  protected by guard confirmation: contact unknown · civil status unknown · guard-rows unknown (a guard repeated across chunks counts once per chunk)',
    ])
  })

  // bug caught: `unknown` leaking into a preview that does know, or into the apply log (the round summary reads the protected figures from it)
  it('a single-chunk dry run and a split apply print the numbers', () => {
    expect(figures(run([A(), R()], [[]], false, 2, [], [], false, 0, [chunk]).out)).toEqual(numbers(2, 0, 3, 1))
    expect(figures(run([A(), R()], [[]], true, 1, [], [], false, 0, [chunk, chunk]).out)).toEqual(numbers(4, 0, 6, 2))
  })
})

describe('before a retry the runner lists the guards whose confirmed phone / civil status the import would replace', () => {
  const HEADING = '=== CONFIRMED DETAILS THIS IMPORT WOULD REPLACE (import run #5 is unfinished or not ok) ==='
  const nameOf = (code: string) => `Synthetic, ${code}`
  const sheetRow = (code: string, n: number, cells: { contact_number?: string; civil_status?: string }) => ({ ...row(code, nameOf(code), [], n), ...cells })
  const person = (code: string, contact_number: string | null, civil_status: string | null = null) => ({
    id: `emp-${code}`, guard_code: code, user_id: `user-${code}`, linked_user_ids: [] as string[], contact_number, civil_status,
  })
  const indexOf = (people: Array<{ id: string; guard_code: string | null }>) =>
    people.map((p) => ({ id: p.id, guard_code: p.guard_code, full_name: nameOf(p.guard_code ?? 'NoCode'), detachment_id: null, status: 'on_duty' }))
  const report = (id: number, code: string, contact_number: string | null, civil_status: string | null = null, over: Record<string, string> = {}) => ({
    id: `rep-${id}`, employee_id: `emp-${code}`, submitted_by: `user-${code}`, submitted_at: '2026-11-01T08:00:00.123456+00:00', contact_number, civil_status, ...over,
  })
  const PHONE = { contact_number: 1, civil_status: 0 }
  const listed = (out: string) => out.split('\n').filter((l) => /^ {2}(code \S+ \()?sheet row \d+\)?: /.test(l))
  const retry = (rows: Array<Record<string, unknown>>, extra: Record<string, unknown>, apply = true, expectCode = 0, employees: Array<{ full_name: string }> = []) =>
    run(rows, [[]], apply, 1, employees, [], false, expectCode, [], [], false, EXPORT_DAY, { accept_run: apply ? 5 : undefined, ...extra })

  const two = () => {
    const people = [person('10000', '09000000001'), person('30000', '09000000002')]
    return {
      rows: [sheetRow('10000', 2, { contact_number: '09000000099' }), sheetRow('30000', 3, { contact_number: '09000000098' })],
      extra: {
        index: indexOf(people),
        details: { employees: people, reports: [report(1, '10000', '09000000001'), report(2, '30000', '09000000002')] },
        answers: { '10000': PHONE },
      },
    }
  }

  // bug caught: a retry after an unfinished run silently replaces numbers guards confirmed, or lists them only after the writes;
  // a guard the import protects (it would change nothing) reported as replaced; a phone or a name in the console
  it('lists a guard the import would overwrite, by code and sheet row, before the run opens; not a protected one; no phone or name', () => {
    const { rows, extra } = two()
    const r = retry(rows, extra)
    expect(listed(r.out)).toEqual(['  code 10000 (sheet row 2): phone'])
    expect(r.out).toContain(HEADING)
    expect(r.out).toContain('  1 guard(s) with a confirmed phone / civil status this import would replace')
    expect(r.out).toContain('put them back afterwards')
    expect(r.out).toContain('Values the unfinished run already replaced are not in this list.')
    expect(r.out.indexOf(HEADING)).toBeLessThan(r.out.indexOf('<run opened>'))
    expect(r.out).not.toMatch(/0900|Synthetic/)
    // the status probe (first chunk), then the questions: both guards together, then halved; every one read-only
    expect(r.calls.read_only).toEqual([['10000'], ['10000', '30000'], ['10000'], ['30000']])
    expect(r.calls.rpc).toEqual([['10000'], ['30000']])
  })

  // bug caught: the split-preview blind spot (#3236): a guard's two sheet rows asked in separate calls get a verdict the apply does not share
  it('sends every sheet row of one guard in the same read-only question, although the rows go in different chunks', () => {
    const { rows, extra } = two()
    const r = retry([rows[0], rows[1], sheetRow('10000', 9, { contact_number: '09000000097' })], { ...extra, details: { ...extra.details, reports: [report(1, '10000', '09000000001')] } })
    expect(r.calls.read_only.slice(1)).toEqual([['10000', '10000']])
    expect(listed(r.out)).toEqual(['  code 10000 (sheet row 2): phone'])
  })

  // bugs caught: the list full of false alarms (a value the guard no longer holds, the same number typed another way, a stranger's report), or missing a
  // real loss (a second number the sheet drops, an admin's link-time confirmation, a civil status, a codeless guard); a `Z` / short-fraction timestamp
  // that Python 3.9 cannot parse would refuse every retry; a future-dated report deciding
  it('lists only values the app holds as the guard last confirmed them, compared by meaning', () => {
    const people = [
      person('10003', '09000000003'), person('10004', '0900-000-0004'), person('10005', '09000000005'),
      person('10006', '09000000006, 09000000066'), person('10007', '09000000007'), person('10008', null, 'married'),
      person('10009', '09000000009', 'Widowed'), { ...person('NoCode', '09000000010'), guard_code: null },
      { ...person('10011', '09000000011'), user_id: null },
    ]
    const rows = [
      sheetRow('10003', 3, { contact_number: '09000000093' }),
      sheetRow('10004', 4, { contact_number: '+63 900 000 0004' }),
      sheetRow('10005', 5, { contact_number: '09000000095' }),
      sheetRow('10006', 6, { contact_number: '09000000006' }),
      sheetRow('10007', 7, { contact_number: '09000000097' }),
      sheetRow('10008', 8, { civil_status: 'single' }),
      sheetRow('10009', 9, { contact_number: '09000000099', civil_status: 'single' }),
      { ...row('', nameOf('NoCode'), [], 10), contact_number: '09000000090' },
      // no account, and a report whose submitter account was deleted: not the guard's own confirmation
      sheetRow('10011', 11, { contact_number: '09000000091' }),
    ]
    const reports = [
      report(1, '10003', '09000000003', null, { submitted_at: '2026-10-01T08:00:00+00:00' }),
      report(2, '10003', '09000000030'),
      report(3, '10004', '9000000004'),
      report(4, '10005', '09000000005', null, { submitted_by: 'user-stranger' }),
      report(5, '10006', '09000000006, 09000000066'),
      report(6, '10008', null, 'Married', { submitted_at: '2026-11-01T08:00:00.5Z' }),
      report(7, '10008', null, 'single', { submitted_at: '2999-01-01T00:00:00+00:00' }),
      report(8, '10009', '09000000009', 'widowed'),
      { ...report(9, 'NoCode', '09000000010') },
      { ...report(10, '10011', '09000000011'), submitted_by: null },
    ]
    const confirmations = [{ id: 1, employee_id: 'emp-10007', contact_number: '09000000007', confirmed_at: '2026-11-02T08:00:00.12+08:00' }]
    const answers = Object.fromEntries(['10003', '10004', '10005', '10006', '10007', '10008', '10009', '10011', ''].map((c) => [c, { contact_number: 1, civil_status: 1 }]))
    const r = retry(rows, { index: indexOf(people), details: { employees: people, reports, confirmations }, answers }, true, 0, [{ full_name: nameOf('NoCode') }])
    expect(listed(r.out)).toEqual([
      '  code 10006 (sheet row 6): phone',
      '  code 10007 (sheet row 7): phone',
      '  code 10008 (sheet row 8): civil status',
      '  code 10009 (sheet row 9): phone, civil status',
      '  sheet row 10: phone',
    ])
    expect(r.out).not.toMatch(/0900|Synthetic|married|widowed/i)
  })

  // bug caught: a guard with two sheet rows whose winning row holds the confirmed value typed another way (the import counts that by text) reported as replaced
  it('does not list a guard whose winning row holds the confirmed value in another format, and lists one whose winning row does not', () => {
    const people = [person('10000', '0900-000-0001', 'Married'), person('30000', '09000000002')]
    const rows = [
      sheetRow('10000', 2, { contact_number: '09000000099', civil_status: 'single' }),
      sheetRow('10000', 3, { contact_number: '+63 900 000 0001', civil_status: 'married' }),
      sheetRow('30000', 4, { contact_number: '09000000002' }),
      sheetRow('30000', 5, { contact_number: '09000000098' }),
    ]
    const reports = [report(1, '10000', '0900-000-0001', 'Married'), report(2, '30000', '09000000002')]
    const app_cells = Object.fromEntries(people.map((p) => [p.guard_code, p]))
    const r = retry(rows, { index: indexOf(people), details: { employees: people, reports }, app_cells })
    expect(listed(r.out)).toEqual(['  code 30000 (sheet row 4): phone'])
  })

  // bug caught: a later chunk's row that reaches a guard only through a code an earlier chunk promotes is judged by nobody, and the list says none
  it('lists as not checked a guard that a later chunk reaches through a code an earlier chunk promotes', () => {
    const people = [person('10000', '09000000001')]
    const rows = [
      { ...sheetRow('20000', 2, { contact_number: '09000000001' }), name: nameOf('10000'), prev_codes: ['10000'] },
      { ...sheetRow('30000', 3, { contact_number: '09000000099' }), name: `${nameOf('10000')} X`, prev_codes: ['20000'] },
    ]
    const r = retry(rows, { index: indexOf(people), details: { employees: people, reports: [report(1, '10000', '09000000001')] }, answers: {} })
    expect(listed(r.out)).toEqual(['  code 10000 (sheet row 3): phone, not checked'])
    expect(r.out).toContain('  1 guard(s) not checked for a replaced phone / civil status')
    expect(r.out).toContain('put them back afterwards')
    expect(r.out).not.toMatch(/0900|Synthetic/)
  })

  // bug caught: chunk one moves A off 90000, so a later row lands on B (through its other previous code, or by name) although before the import it
  // matched A: B's confirmed phone is replaced and B is in neither list
  it.each([
    ['through another previous code', '70000', ['90000', '10000']],
    ['by name, its own code released', '90000', []],
  ])('lists as not checked a guard a later row reaches %s once an earlier chunk moved another guard off a code', (_label, code, prev_codes) => {
    const people = [person('90000', null), person('10000', '09000000001')]
    const rows = [
      { ...sheetRow('80000', 2, {}), name: nameOf('90000'), prev_codes: ['90000'] },
      { ...sheetRow(code, 3, { contact_number: '09000000099' }), name: nameOf('10000'), prev_codes },
    ]
    const r = retry(rows, { index: indexOf(people), details: { employees: people, reports: [report(1, '10000', '09000000001')] }, answers: {} })
    expect(listed(r.out)).toEqual(['  code 10000 (sheet row 3): phone, not checked'])
  })

  // bug caught: a direct row in the same chunk as a previous-code row moves the guard back to the old code in the walk (the import writes a guard code for
  // previous-code matches only), so a later row reaching them through the new code is judged by nobody
  it('keeps the new code when the same chunk also has a direct row for the old one, and lists the guard a later chunk reaches through it', () => {
    const people = [person('90000', '09000000001')]
    const rows = [
      { ...sheetRow('80000', 2, { contact_number: '09000000001' }), name: nameOf('90000'), prev_codes: ['90000'] },
      sheetRow('90000', 3, { contact_number: '09000000001' }),
      { ...sheetRow('70000', 4, { contact_number: '09000000099' }), name: `${nameOf('90000')} X`, prev_codes: ['80000'] },
    ]
    const r = retry(rows, { chunk: 2, index: indexOf(people), details: { employees: people, reports: [report(1, '90000', '09000000001')] }, answers: {} })
    expect(listed(r.out)).toEqual(['  code 90000 (sheet row 4): phone, not checked'])
  })

  // bug caught: every normal import (and preview) paying the detail reads, or printing a list that reads as if something were about to be lost
  it('a normal apply and a dry run after an ok run make no detail reads and print no list', () => {
    const { rows, extra } = two()
    const runs = [{ run_id: 3, ok: false, finished_at: '2026-12-01T00:00:00+00:00' }, { run_id: 4, ok: true, finished_at: '2026-12-08T00:00:00+00:00' }]
    for (const r of [retry(rows, { ...extra, runs, accept_run: undefined }), retry(rows, { ...extra, runs }, false)]) {
      expect(r.calls.detail_reads).toEqual([])
      expect(r.out).not.toContain('CONFIRMED DETAILS')
    }
  })

  // bug caught: the preview the operator reads before accepting a run saying nothing about what the retry will replace
  it.each([
    ['not ok', { run_id: 5, ok: false, finished_at: '2026-12-10T00:00:00+00:00' }],
    ['unfinished', { run_id: 5, ok: null, finished_at: null }],
  ])('a dry run whose newest import run is %s prints the list', (_label, newest) => {
    const { rows, extra } = two()
    const r = retry(rows, { ...extra, runs: [{ run_id: 4, ok: true, finished_at: '2026-12-01T00:00:00+00:00' }, newest] }, false)
    expect(r.out).toContain(HEADING)
    expect(listed(r.out)).toEqual(['  code 10000 (sheet row 2): phone'])
  })

  // bug caught: the list's reads running between the last day check and the run opening: a sheet at the edge of the window passes, the Manila day ends
  // during the scan, and the database refuses it only after the run is open
  it('checks the sheet day after the list is built, so a day that ends during the scan refuses before the run opens', () => {
    const { rows, extra } = two()
    const r = retry(rows, { ...extra, today_after_scan: '2026-12-30' }, true, 2)
    expect(r.out).toContain(HEADING)
    expect(r.err).toContain('REFUSED')
    expect(r.calls.run_days).toEqual([])
    expect(r.calls.rpc).toEqual([])
  })

  // bug caught: a retry that goes ahead without the list it owes (or prints the error text, which can carry row values); a preview lost to the same error
  it('a read error refuses an accept-run apply before anything is opened or sent; a dry run notes it and goes on', () => {
    const { rows, extra } = two()
    const applied = retry(rows, { ...extra, detail_error: 'reports' }, true, 2)
    expect(applied.calls.run_days).toEqual([])
    expect(applied.calls.rpc).toEqual([])
    expect(applied.err).toContain('REFUSED')
    expect(applied.err).toContain('(RuntimeError); nothing was imported, try again')
    expect(applied.out + applied.err).not.toMatch(/boom|0900/)

    const preview = retry(rows, { ...extra, detail_error: 'reports', runs: [{ run_id: 5, ok: false, finished_at: '2026-12-10T00:00:00+00:00' }] }, false)
    expect(preview.out).toContain('NOTE: could not build the list of confirmed details this import would replace (RuntimeError)')
    expect(preview.out).toContain('DRY RUN only — no rows modified.')
    expect(preview.calls.rpc).toEqual([['10000'], ['30000']])
  })
})

describe('the pre-run pass is chunk-aware, in a dry run too (layer 1 through the runner)', () => {
  const P = () => row('14600', TAVOLO)

  it('lists the sheet-internal holder drop in a DRY run and never sends the row', () => {
    const r = run([P(), Q()], [[]], false)
    expect(r.calls.rpc).toEqual([['14600']])
    expect(dropped(r.out)).toHaveLength(1)
    expect(dropped(r.out)[0]).toContain('code 20001 (sheet row 7): names differ - its previous code 14600 will belong to a different employee')
    expect(r.out).not.toContain('Tavolo')
    expect(summaryCount(r.out)).toBe(1)
    expect(r.calls.get).toBe(1)
  })

  it('the same two rows in one chunk (--chunk 2) both go: the RPC matches the chunk against the pre-chunk state', () => {
    const r = run([P(), Q()], [[]], false, 2)
    expect(r.calls.rpc).toEqual([['14600', '20001']])
    expect(summaryCount(r.out)).toBe(0)
  })

  it('on --apply the sheet-internal drop is found once, by the pre-run pass, and the later re-read sees nothing new', () => {
    const r = run([P(), Q()], [[], [emp('14600', TAVOLO)]], true)
    expect(r.calls.rpc).toEqual([['14600']])
    expect(summaryCount(r.out)).toBe(1)
    expect(r.out).not.toContain('WARNING') // the simulation predicted 14600 = Tavolo exactly
    expect(r.calls.get).toBe(1) // the dropped row leaves only chunk 1, which is never re-checked: just the pre-run read
  })
})

describe('a codeless row is admitted only by a NON-placeholder employee of that name (review round 2: the RPC never name-matches a DMC placeholder)', () => {
  const codeless = () => ({ guard_code: null, name: 'Placeholder, Open', status: 'on_duty', birth_date: '1990-05-05', prev_codes: [] as string[], _sheet_row: 5 })
  // bug caught: the name preflight read every employee, so a row whose only namesake is a placeholder was sent; the RPC then inserted a new person
  // (correct) but the run log never listed the row as an unknown codeless row for HR
  it('skips and reports a codeless row whose name only a placeholder holds, like any other unknown codeless row', () => {
    const r = run([codeless()], [[]], false, 1, [{ full_name: 'Placeholder, Open', is_placeholder: true }])
    expect(r.calls.rpc).toEqual([])
    expect(r.out).toContain('SKIPPED 1 codeless row(s) with no exact name match')
    // bug caught: the skipped-codeless list printing the name and birth date; a codeless row is named by its sheet row alone
    expect(r.out).toContain('- sheet row 5 status=on_duty')
    expect(r.out).not.toContain('Placeholder, Open')
    expect(r.out).not.toContain('1990-05-05')
  })

  it('still admits it when a real employee holds the name (control)', () => {
    const r = run([codeless()], [[]], false, 1, [{ full_name: 'Placeholder, Open', is_placeholder: true }, { full_name: 'placeholder, open ' }])
    expect(r.calls.rpc).toEqual([['']])
    expect(r.out).not.toContain('SKIPPED')
  })

  // bug caught: a placeholder promoted by assigning a guard code (flag still true) is a real guard; the runner skipped its codeless sheet row as unmatched while the RPC would match it
  it('admits it when the namesake is a placeholder that holds a guard code (a real guard)', () => {
    const r = run([codeless()], [[]], false, 1, [{ full_name: 'Placeholder, Open', is_placeholder: true, guard_code: 'G-77' }])
    expect(r.calls.rpc).toEqual([['']])
    expect(r.out).not.toContain('SKIPPED')
  })
})

// Review round 1 of #218 (R1-B1): the same-name merge needs evidence of ONE person, read from the database before dedupe runs.
describe('a same-name group whose codes belong to two different employees is not merged (real dedupe, employees read first)', () => {
  const rowOf: Record<string, number> = { '10001': 11, '20002': 12, '30003': 13, '40004': 14 }
  const same = (code: string, prev: string[] = []) => row(code, TAVOLO, prev, rowOf[code])
  // bug caught: two namesakes each holding their own code were merged into one "reapplicant": the lower-code row was dropped (its employee lost
  // the update) and its code was written into the other employee's previous_guard_codes by the RPC's direct-match branch
  it('keeps both rows standing with untouched prev_codes, and reports the group', () => {
    const r = run([same('10001'), same('20002')], [[]], false, 10, [
      { id: 'e1', full_name: TAVOLO, guard_code: '10001' },
      { id: 'e2', full_name: TAVOLO, guard_code: '20002' },
    ], [], false, 0, [], [], true)
    expect(r.calls.rpc).toEqual([['10001', '20002']])
    expect(r.calls.prev).toEqual([[[], []]])
    expect(r.out).toContain('KEPT APART 1 same-name group(s)')
    expect(r.out).toContain('- codes=10001,20002 sheet rows=11,12 employees=2')
    expect(r.out).not.toContain('Tavolo') // bug caught: the KEPT APART / HELD BACK lines naming the namesakes
    expect(r.out).toContain('kept_namesakes=1')
  })

  // bug caught: the RPC matches by CURRENT code only, so a row whose code is just e2's OLD code fell to the by-name step and landed on e1
  // (the oldest namesake): both rows updated e1 and e2 got nothing
  it('holds back the row whose code is only a PREVIOUS code of an employee: not sent, reported; the other row is sent', () => {
    const r = run([same('10001'), same('20002')], [[]], false, 10, [
      { id: 'e1', full_name: TAVOLO, guard_code: '10001' },
      { id: 'e2', full_name: TAVOLO, guard_code: '30003', previous_guard_codes: ['20002'] },
    ], [], false, 0, [], [], true)
    expect(r.calls.rpc).toEqual([['10001']])
    expect(r.out).toContain('KEPT APART 1 same-name group(s)')
    expect(r.out).toContain("HELD BACK (would match by name only, not sent): code 20002 (sheet row 12)")
    expect(r.out).not.toContain('Tavolo')
    expect(r.out).toContain('held_back=1')
  })

  // bug caught: a prev_code that is a current code only proves SOME match; the RPC sends the row to THAT employee. Here 20002 (B's old code) lists
  // A's current code as a previous code, so it would land on A beside A's own row 10001 and B would get nothing
  it('holds back a row whose prev_code points at ANOTHER employee than the one that held its own code', () => {
    const r = run([same('10001'), same('20002', ['10001'])], [[]], false, 10, [
      { id: 'e1', full_name: TAVOLO, guard_code: '10001' },
      { id: 'e2', full_name: TAVOLO, guard_code: '30003', previous_guard_codes: ['20002'] },
    ], [], false, 0, [], [], true)
    expect(r.calls.rpc).toEqual([['10001']])
    expect(r.out).toContain("HELD BACK (would land on another employee, not sent): code 20002 (sheet row 12)")
  })

  // bug caught: two sheet rows of one kept-apart group that the RPC sends to the SAME employee (10001 is e1's current code, 20002 is e1's old code
  // linking to 10001) would both update e1, the later row overwriting the first; both must be held back, the row with its own target still sent
  it('holds back every row that shares a target, and sends the row with its own target', () => {
    const r = run([same('10001'), same('20002', ['10001']), same('30003')], [[]], false, 10, [
      { id: 'e1', full_name: TAVOLO, guard_code: '10001', previous_guard_codes: ['20002'] },
      { id: 'e2', full_name: TAVOLO, guard_code: '30003' },
    ], [], false, 0, [], [], true)
    expect(r.calls.rpc).toEqual([['30003']])
    expect(r.out).toContain("HELD BACK (same target as another row, not sent): code 10001 (sheet row 11)")
    expect(r.out).toContain("HELD BACK (same target as another row, not sent): code 20002 (sheet row 12)")
    expect(r.out).toContain('held_back=2')
  })

  // bug caught: with every coded row of a kept-apart group held back, a CODELESS row of the same name survived and the RPC's name fallback wrote it
  // onto the oldest namesake
  it('also holds back a codeless row of the same name when the group is kept apart', () => {
    const codeless = { guard_code: null, name: TAVOLO, status: 'on_duty', birth_date: null, prev_codes: [] as string[], _sheet_row: 15 }
    const r = run([same('20002'), same('40004'), codeless], [[]], false, 10, [
      { id: 'e1', full_name: TAVOLO, guard_code: '50005', previous_guard_codes: ['40004'] },
      { id: 'e2', full_name: TAVOLO, guard_code: '30003', previous_guard_codes: ['20002'] },
    ], [], false, 0, [], [], true)
    expect(r.calls.rpc).toEqual([])
    expect(r.out).toContain('HELD BACK (would match by name only, not sent): sheet row 15')
    expect(r.out).toContain('held_back=3')
  })

  // control: a prev_code that is a current code lets the RPC match by code, so that row stands
  it('keeps a row whose own code is an old code but whose prev_code is a current code (matchable by code)', () => {
    const r = run([same('10001'), same('20002', ['30003'])], [[]], false, 10, [
      { id: 'e1', full_name: TAVOLO, guard_code: '10001' },
      { id: 'e2', full_name: TAVOLO, guard_code: '30003', previous_guard_codes: ['20002'] },
    ], [], false, 0, [], [], true)
    expect(r.calls.rpc).toEqual([['10001', '20002']])
    expect(r.out).not.toContain('HELD BACK')
  })

  // control: the reapplication path still merges when only ONE employee holds a code (old code held, new code unheld)
  it('still merges a reapplicant: one employee holds the old code, the new code is unheld', () => {
    const r = run([same('10001'), same('20002')], [[]], false, 10, [
      { id: 'e1', full_name: TAVOLO, guard_code: '10001' },
    ], [], false, 0, [], [], true)
    expect(r.calls.rpc).toEqual([['20002']])
    expect(r.calls.prev).toEqual([[['10001']]])
    expect(r.out).not.toContain('KEPT APART')
  })
})

// R1-S1 of the fixed-names PR. Failure caught: a runner that hard-codes (or loses) the export day instead of reading it from the sheet's name still
// passes every other case here, and then records the wrong day in the import run and sends it to the chunk RPC (its app-wins protection and the statistics
// window key on it). A second sheet date shows the day follows the sheet, for the run, the read-only probe and every chunk.
// #503. The shipped report is written by gen_ship_report.py, which is stubbed here only where it would read the sheet or the database: the round's
// export day and resolver counters are read from its own source, so these tests survive the next round's figures.
describe('the rows the run held back reach the ship report (#503)', () => {
  const GEN = join(SCRIPTS, 'gen_ship_report.py')
  const GEN_DRIVER = [
    'import hashlib, importlib.util, json, re, runpy, sys, types',
    'from collections import Counter',
    'sys.modules["openpyxl"] = types.SimpleNamespace(load_workbook=None)',
    'gen, scripts, sheet, note, sheet_rows = sys.argv[1:6]',
    'sheet_rows = json.loads(sheet_rows)',
    'sys.path.insert(0, scripts)',
    'src = open(gen, encoding="utf-8").read()',
    'counts = {k: int(v) for k, v in re.findall(r\'"(\\w+)": (\\d+)\', re.search(r"_apply_resolver = \\{(.*?)\\}", src, re.S).group(1))}',
    'names_digest = re.search(r\'"unmatched_names": "([0-9a-f]+)"\', src).group(1)',
    'real_sha256 = hashlib.sha256',
    'marker = ("marker\\t%d" % counts["unmatched"]).encode()',
    'hashlib.sha256 = lambda data=b"": types.SimpleNamespace(hexdigest=lambda: names_digest) if data == marker else real_sha256(data)',
    'real_spec = importlib.util.spec_from_file_location',
    'def stubbed_spec(name, location, *a, **k):',
    '    spec = real_spec(name, location, *a, **k)',
    '    if name == "reseed_parser":',
    '        load = spec.loader.exec_module',
    '        def exec_module(m):',
    '            load(m)',
    '            m.load_env = lambda: {"NEXT_PUBLIC_SUPABASE_URL": "http://stub", "SUPABASE_SERVICE_ROLE_KEY": "stub"}',
    '            m.http_get_all = lambda url, key, path: []',
    '            m.DetachmentResolver = lambda dets: types.SimpleNamespace(matched_exact=counts["exact"], matched_strip=counts["strip"], matched_alias=counts["alias"],',
    '                matched_redirect=counts["redirect"], none_or_blank=counts["none"], unmatched=Counter(marker=counts["unmatched"]))',
    '            m.load_rows = lambda resolver: sheet_rows or []',
    '            if sheet_rows is None:',
    '                m.dedupe = lambda rows: ([], [], [], [])',
    '        spec.loader.exec_module = exec_module',
    '    return spec',
    'importlib.util.spec_from_file_location = stubbed_spec',
    'sys.argv = ["gen", "--sheet", sheet, "--note-file", note]',
    'runpy.run_path(gen, run_name="__main__")',
  ].join('\n')
  const day = /^CAPTURED_FOR = "([0-9-]+)"/m.exec(readFileSync(GEN, 'utf8'))![1]
  const held = () => [A(), row('80000', TAVOLO, ['90000'], 5), row('70000', 'Tavolo, Quenti', ['90000'], 6)]
  // Runs the generator and returns what it refused with ('' when it wrote the report). With `sheetRows` it parses those rows and runs the real dedup.
  const generate = (sheet: string, note: string, sheetRows: Array<Record<string, unknown>> | null = null): string => {
    try {
      execFileSync(PYTHON, ['-c', GEN_DRIVER, GEN, SCRIPTS, sheet, note, JSON.stringify(sheetRows)], { encoding: 'utf8', stdio: 'pipe' })
      return ''
    } catch (e) {
      return (e as { stderr: string }).stderr
    }
  }

  it('the run saves them beside the report, the generator lists them, and refuses a missing, dry-run or other-sheet list', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reseed-held-'))
    try {
      const sheet = join(dir, `${day}-guards.xlsx`)
      const note = join(dir, 'note.html')
      const stem = `${day}-guard-roster-reseed-deliverable`
      const report = join(dir, `${stem}.html`)
      const list = join(dir, `${stem}-held-back.json`)
      const dryList = join(dir, `${stem}-held-back-dryrun.json`)
      writeFileSync(sheet, 'synthetic sheet bytes')
      writeFileSync(note, '<p>synthetic note</p>')
      const importRun = (apply: boolean) =>
        run(held(), [[emp('90000', TAVOLO)]], apply, 1, [], [], false, 0, [], [], false, day, { sheet, today: day })
      // bug caught: a report that says "None" because nothing told it what the run held back
      expect(generate(sheet, note)).toContain('REFUSED: the list of rows the apply held back is missing')
      const dry = importRun(false)
      expect(existsSync(list)).toBe(false)
      expect(JSON.parse(readFileSync(dryList, 'utf8'))).toMatchObject({ sheet: `${day}-guards.xlsx`, applied: false })
      expect(dry.out).toContain(dryList)
      expect(generate(sheet, note)).toContain('is missing')
      copyFileSync(dryList, list) // a renamed dry-run list is still a dry run
      expect(generate(sheet, note)).toContain('REFUSED: the list of rows the apply held back is from a dry run')
      expect(existsSync(report)).toBe(false)

      const applied = importRun(true)
      expect(applied.out).toContain(list)
      expect(applied.out).not.toContain('Tavolo')
      expect(generate(sheet, note)).toBe('')
      const html = readFileSync(report, 'utf8')
      expect(html).toContain('2 row(s) held back: rows of the sheet name the same previous code')
      expect(html).toContain('<td>80000</td><td>Tavolo, Quenti V.</td>')
      expect(html).toContain('<td>70000</td><td>Tavolo, Quenti</td>')
      // bug caught: the run summary HR reads first saying 0 held back above a section that lists two
      expect(html).toContain('Held back (shared previous code)</div><div class="val">2</div>')
      expect(html).toContain('Held back (same name, see reason)</div><div class="val">0</div>')

      // bug caught: another export of the same day reported with this run's rows
      rmSync(report)
      writeFileSync(sheet, 'another export of the same day')
      expect(generate(sheet, note)).toContain('REFUSED: the list of rows the apply held back was saved for another sheet')
      writeFileSync(list, '{"sheet": ')
      expect(generate(sheet, note)).toContain('REFUSED: cannot read the list of rows the apply held back')
      expect(existsSync(report)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // bug caught (#527): the generator re-ran the dedup with no DB read, so namesakes the apply kept apart were reported as merged, with 0 kept apart,
  // 0 held back and an empty namesake section
  it('reports the dedup the apply ran: namesakes kept apart and held back, not merged; the figures add up', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reseed-held-'))
    try {
      const sheet = join(dir, `${day}-guards.xlsx`)
      const note = join(dir, 'note.html')
      const stem = `${day}-guard-roster-reseed-deliverable`
      writeFileSync(sheet, 'synthetic sheet bytes')
      writeFileSync(note, '<p>synthetic note</p>')
      // two namesakes (the DB says two employees; 20002 is only an OLD code of one) and one real reapplicant
      const rows = [
        row('10001', TAVOLO, [], 11),
        { ...row('20002', TAVOLO, [], 12), contact_number: '09000000001' },
        row('40004', SHEET, [], 13),
        row('50005', SHEET, [], 14),
      ]
      run(rows, [[]], true, 10, [
        { id: 'e1', full_name: TAVOLO, guard_code: '10001' },
        { id: 'e2', full_name: TAVOLO, guard_code: '30003', previous_guard_codes: ['20002'] },
        { id: 'e3', full_name: SHEET, guard_code: '40004' },
      ], [], false, 0, [], [], true, day, { sheet, today: day })
      // bug caught: whole sheet rows (other personal fields) saved beside the report
      expect(readFileSync(join(dir, `${stem}-held-back.json`), 'utf8')).not.toContain('09000000001')
      expect(generate(sheet, note, rows)).toBe('')
      const html = readFileSync(join(dir, `${stem}.html`), 'utf8')
      const figure = (label: string) => new RegExp(`${label.replace(/[()]/g, '\\$&')}</div><div class="val">(\\d+)<`).exec(html)?.[1]
      // 4 raw = 2 after dedup + 0 skipped + 1 merged + 1 held back
      expect({
        raw: figure('Raw rows in xls'),
        afterDedup: figure('After dedup'),
        skipped: figure('Skipped (same code, diff names)'),
        merged: figure('Merged (same name, diff codes)'),
        keptApart: figure('Kept apart (namesakes)'),
        heldBack: figure('Held back (same name, see reason)'),
      }).toEqual({ raw: '4', afterDedup: '2', skipped: '0', merged: '1', keptApart: '1', heldBack: '1' })
      expect(html).toContain(`<tr><td>${TAVOLO}</td><td>10001, 20002</td><td>2</td><td>20002 (would match by name only)</td></tr>`)
      expect(html).toContain(`<tr><td>50005</td><td>40004</td><td>${SHEET}</td></tr>`)
      expect(html).not.toContain(`<td>10001</td><td>${TAVOLO}</td></tr>`)
      expect(html).not.toContain(`<td>20002</td><td>10001</td>`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // bug caught: a list saved by the earlier runner (no dedup result) read as "nothing kept apart, nothing held back, nothing merged"
  it('refuses a saved list that has no dedup result, or a broken one, and writes no report', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reseed-held-'))
    try {
      const sheet = join(dir, `${day}-guards.xlsx`)
      const note = join(dir, 'note.html')
      const stem = `${day}-guard-roster-reseed-deliverable`
      const list = join(dir, `${stem}-held-back.json`)
      writeFileSync(sheet, 'synthetic sheet bytes')
      writeFileSync(note, '<p>synthetic note</p>')
      run(held(), [[emp('90000', TAVOLO)]], true, 1, [], [], false, 0, [], [], false, day, { sheet, today: day })
      const { dedup, ...earlierShape } = JSON.parse(readFileSync(list, 'utf8'))
      writeFileSync(list, JSON.stringify(earlierShape))
      expect(generate(sheet, note)).toContain('REFUSED: the list of rows the apply held back has no dedup result')
      writeFileSync(list, JSON.stringify({ ...earlierShape, dedup: { ...dedup, namesakes: [{ name: TAVOLO }] } }))
      expect(generate(sheet, note)).toContain('REFUSED: cannot read the list of rows the apply held back')
      expect(existsSync(join(dir, `${stem}.html`))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // bug caught: the earlier apply's list could be neither removed nor rewritten after the chunks had gone, so the report generator took it for this run's
  it('an apply that cannot remove the earlier list is refused before anything is sent; a dry run is not', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reseed-held-'))
    try {
      const sheet = join(dir, `${day}-guards.xlsx`)
      const list = join(dir, `${day}-guard-roster-reseed-deliverable-held-back.json`)
      writeFileSync(sheet, 'synthetic sheet bytes')
      const importRun = (apply: boolean, expectCode = 0) =>
        run(held(), [[emp('90000', TAVOLO)]], apply, 1, [], [], false, expectCode, [], [], false, day, { sheet, today: day })
      importRun(true)
      const earlier = readFileSync(list, 'utf8')
      chmodSync(dir, 0o500)
      const refused = importRun(true, 2)
      expect(refused.calls.rpc).toEqual([])
      expect(refused.calls.run_days).toEqual([])
      expect(refused.calls.sweep).toEqual([])
      expect(refused.err).toContain('REFUSED: cannot remove the earlier held-back list')
      expect(refused.err).toContain(list)
      expect(readFileSync(list, 'utf8')).toBe(earlier)
      expect(importRun(false).calls.rpc.length).toBeGreaterThan(0)
    } finally {
      chmodSync(dir, 0o700)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // bug caught: an apply the database refuses sends nothing, yet the last apply's list (the only record of what it held back) is gone;
  // and the other way round, the old list coming back after a chunk was sent, so the report takes it for this run's
  it('an apply whose run does not open keeps the earlier list; one that cannot delete it sends nothing; one that stopped later does not bring it back', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reseed-held-'))
    try {
      const sheet = join(dir, `${day}-guards.xlsx`)
      const name = `${day}-guard-roster-reseed-deliverable-held-back.json`
      const list = join(dir, name)
      const lists = () => readdirSync(dir).filter((f) => f.includes('held-back'))
      writeFileSync(sheet, 'synthetic sheet bytes')
      const importRun = (stopAt?: 'open' | 'lock' | 'send') =>
        run(held(), [[emp('90000', TAVOLO)]], true, 1, [], [], false, stopAt ? 1 : 0, [], [], false, day, { sheet, today: day, stop_at: stopAt })
      importRun()
      const earlier = readFileSync(list, 'utf8')

      expect(importRun('open').calls.rpc).toEqual([])
      expect(lists()).toEqual([name])
      expect(readFileSync(list, 'utf8')).toBe(earlier)

      // the folder is locked between the check and the deletion: nothing may be sent while that list is still there
      const locked = importRun('lock')
      chmodSync(dir, 0o700)
      expect(locked.calls.rpc).toEqual([])
      expect(locked.err).toContain('the earlier held-back list could not be deleted')
      expect(readFileSync(list, 'utf8')).toBe(earlier)

      expect(importRun('send').calls.rpc).toHaveLength(1)
      expect(lists()).toEqual([])
    } finally {
      chmodSync(dir, 0o700)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // bug caught: the export replaced at the same path mid-run and the list saved under the replacement's digest, so the other sheet's report accepts these rows
  it('a sheet replaced during the run publishes no list; one replaced while it is read is refused before anything is sent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reseed-held-'))
    try {
      const sheet = join(dir, `${day}-guards.xlsx`)
      const importRun = (at: string, expectCode = 0) => {
        writeFileSync(sheet, 'synthetic sheet bytes')
        return run(held(), [[emp('90000', TAVOLO)]], true, 1, [], [], false, expectCode, [], [], false, day, { sheet, today: day, replace_sheet: at })
      }
      const during = importRun('send')
      expect(during.calls.rpc).toEqual([['10000']])
      expect(during.calls.sweep).toHaveLength(1)
      expect(during.out).toContain('HELD-BACK LIST NOT SAVED (the sheet was replaced or removed during the run)')
      expect(readdirSync(dir).filter((f) => f.includes('held-back'))).toEqual([])

      const whileRead = importRun('parse', 2)
      expect(whileRead.calls.rpc).toEqual([])
      expect(whileRead.calls.probe).toBe(0)
      expect(whileRead.calls.run_days).toEqual([])
      expect(whileRead.err).toContain('REFUSED: the sheet was replaced or removed while it was being read')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // bug caught: a full disk or an unwritable folder at the very end aborting a finished live import (the run then closes as failed), or passing silently
  it('a list that cannot be written is reported and the import still completes', () => {
    const r = run(held(), [[emp('90000', TAVOLO)]], true)
    expect(r.calls.rpc).toEqual([['10000']])
    expect(r.calls.sweep).toHaveLength(1)
    expect(r.out).toContain('HELD-BACK LIST NOT SAVED')
    expect(r.out).not.toContain('Tavolo')
  })
})

describe('the runner forwards the sheet\'s own export day', () => {
  it.each(['2026-12-15', '2026-12-10'])('an apply of the %s sheet records that day on the run and on every chunk call', (day) => {
    const r = run([A(), R()], [[]], true, 1, [], [], false, 0, [], [], false, day)
    expect(r.calls.rpc.length).toBe(2)
    expect(r.calls.run_days).toEqual([day])
    expect(r.calls.rpc_days).toEqual([day, day, day]) // the read-only probe, then the two chunks
  })
})

// Review round 1 of #2602 (R1-B2, R1-B3): refusals that must happen before anything is read, opened or written.
describe('the chunked runner and the 2026-11-24 report generator refuse bad input up front', () => {
  const fails = (args: string[], code: string) => {
    try {
      execFileSync(PYTHON, ['-c', code, ...args], { encoding: 'utf8', stdio: 'pipe' })
    } catch (e) {
      const err = e as { status: number; stderr: string }
      return { status: err.status, stderr: err.stderr }
    }
    throw new Error('expected a non-zero exit')
  }

  // bug caught: `--apply --chunk -1` ran zero batches, yet opened and closed the tracked import run OK (stale-leave sweep
  // included) and exited 0, recording the export day as imported with nothing sent
  it('rejects a non-positive --chunk with a usage error before the import run opens', () => {
    const code = [
      'import importlib.util, sys, types',
      'sys.modules["openpyxl"] = types.SimpleNamespace(load_workbook=None)',
      'sys.path.insert(0, sys.argv[2])',
      'spec = importlib.util.spec_from_file_location("r", sys.argv[1])',
      'm = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(m)',
      'm.import_run.tracked_import_run = lambda *a, **k: (_ for _ in ()).throw(AssertionError("import run opened"))',
      'sys.argv = ["runner", "--sheet", "/nonexistent/x.xlsx", "--apply", "--chunk", "-1"]',
      'sys.exit(m.main())',
    ].join('\n')
    const r = fails([join(SCRIPTS, runner), SCRIPTS], code)
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('--chunk must be a positive integer')
  })

  // bug caught: a sheet whose name carries no export date reached the import run, which then recorded a guessed export day
  // (the statistics window of the run ends on it) instead of stopping; the day now comes from the sheet name alone
  it('refuses a sheet whose name has no export date, before any network call or import run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reseed-nodate-'))
    try {
      const sheet = join(dir, 'guards-profiling.xlsx')
      writeFileSync(sheet, 'not a real workbook')
      const code = [
        'import importlib.util, sys, types',
        'sys.modules["openpyxl"] = types.SimpleNamespace(load_workbook=None)',
        'sys.path.insert(0, sys.argv[2])',
        'spec = importlib.util.spec_from_file_location("r", sys.argv[1])',
        'm = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(m)',
        'def no_network(*a, **k):',
        '    raise AssertionError("network or import run reached")',
        'm.r.load_env = no_network',
        'm.r.http_get_all = no_network',
        'm.import_run.tracked_import_run = no_network',
        'sys.argv = ["runner", "--sheet", sys.argv[3], "--apply"]',
        'sys.exit(m.main())',
      ].join('\n')
      const r = fails([join(SCRIPTS, runner), SCRIPTS, sheet], code)
      expect(r.status).toBe(2)
      expect(r.stderr).toContain('REFUSED: the sheet name must start with its export date')
      expect(r.stderr).not.toContain('AssertionError')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // bug caught: a sheet from another round (stale, future-dated or an impossible date) passed the runner's date-prefix check and opened a
  // live import run; the database's export-day window then refused it AFTER the run was opened, so the run closed failed and blocked the next
  // legitimate import until an operator accepted it. The day is validated, and the window enforced for --apply, before any network call.
  describe.each([
    ['older than 14 days', '2026-12-03'],
    ['in the future', '2026-12-19'],
    ['not a calendar date', '2026-02-31'],
  ])('an apply with a sheet dated %s', (_label, day) => {
    it('is refused before any network call or import run', () => {
      const code = [
        'import importlib.util, sys, types, datetime',
        'sys.modules["openpyxl"] = types.SimpleNamespace(load_workbook=None)',
        'sys.path.insert(0, sys.argv[2])',
        'spec = importlib.util.spec_from_file_location("r", sys.argv[1])',
        'm = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(m)',
        'def no_network(*a, **k):',
        '    raise AssertionError("network or import run reached")',
        'm.r.load_env = no_network',
        'm.r.http_get_all = no_network',
        'm.import_run.tracked_import_run = no_network',
        'm.import_run.today_pht = lambda: datetime.date(2026, 12, 18)',
        'm.require_sheet = lambda arg: __import__("pathlib").Path(arg)',
        'sys.argv = ["runner", "--sheet", sys.argv[3], "--apply"]',
        'sys.exit(m.main())',
      ].join('\n')
      const r = fails([join(SCRIPTS, runner), SCRIPTS, `/nonexistent/${day}-guards.xlsx`], code)
      expect(r.status).toBe(2)
      expect(r.stderr).toContain('REFUSED')
      expect(r.stderr).not.toContain('AssertionError')
    })
  })

  // R2-S1 of the fixed-names PR. bug caught: a sheet exactly 14 days old passed the first window check, the preflight crossed Manila midnight, and the
  // database then refused it after the run was open (a failed run that blocks the next import). The window is checked again right before the run opens.
  it('an apply is refused when the Manila day has moved on during the preflight, before the run opens', () => {
    const r = run([A()], [[]], true, 1, [], [], false, 2, [], [], false, '2026-12-04', { today_later: '2026-12-19' })
    expect(r.calls.run_days).toEqual([])
    expect(r.calls.rpc).toEqual([])
  })

  // R2-F1. bug caught: an earlier round's sheet (inside the 14 days) passed the window check, the run opened, and the database refused the export day
  // as older than the last imported sheet: a failed run that blocks the next import. Read-only run-table read, refused before the run opens.
  it('an apply with a sheet older than the last imported one is refused before the run opens', () => {
    const r = run([A()], [[]], true, 1, [], [], false, 2, [], [], false, '2026-12-08', { runs: [{ run_id: 3, run_day: '2026-12-16', covered_through: '2026-12-15' }] })
    expect(r.calls.run_days).toEqual([])
    expect(r.calls.rpc).toEqual([])
  })

  it('an apply with a sheet as new as the last imported one still opens the run', () => {
    const r = run([A()], [[]], true, 1, [], [], false, 0, [], [], false, '2026-12-15', { runs: [{ run_id: 3, run_day: '2026-12-16', covered_through: '2026-12-15' }] })
    expect(r.calls.run_days).toEqual(['2026-12-15'])
  })

  // #299 R1-B1: http_503_codelike is a gateway page whose request id merely contains the digits 42703; only a 4xx with that exact JSON `code` may skip the check.
  // #299. bug caught: any error on the run-table read (a timeout, a dropped connection, a 5xx, the short read of http_get_all) skipped the "older than
  // the last imported sheet" check, so an older sheet opened the run and the database refused it afterwards: a not-ok run that blocks the next import.
  it.each(['urlerror', 'timeout', 'short_read', 'http_503', 'http_503_codelike'])('an apply whose earlier-runs read did not succeed (%s) is refused before the run opens', (runsError) => {
    const r = run([A()], [[]], true, 1, [], [], false, 2, [], [], false, '2026-12-15', { runs_error: runsError })
    expect(r.calls.run_days).toEqual([])
    expect(r.calls.rpc).toEqual([])
  })

  // #299 regression guard. bug caught: treating a database without the run table (or its covered_through column) as a refusal would block every import there.
  it.each(['missing_table', 'missing_column'])('an apply against a database without the run table or column (%s) skips the check with a note and opens the run', (runsError) => {
    const r = run([A()], [[]], true, 1, [], [], false, 0, [], [], false, '2026-12-08', { runs_error: runsError })
    expect(r.out).toContain('NOTE: could not read the earlier import runs')
    expect(r.calls.run_days).toEqual(['2026-12-08'])
  })

  // bug caught: a stale $RESEED_SHEET pointing at another round's export made the generator write the canonical
  // 2026-11-24 "APPLIED (LIVE)" report from that sheet's names plus this round's hard-coded figures
  it('the generator refuses a sheet that is not dated 2026-11-24, before reading it or writing a report', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reseed-gen-'))
    try {
      const sheet = join(dir, '2026-11-13-guards.xlsx')
      writeFileSync(sheet, 'not a real workbook')
      const code = [
        'import runpy, sys, types',
        'sys.modules["openpyxl"] = types.SimpleNamespace(load_workbook=None)',
        'gen, scripts, sheet = sys.argv[1:4]',
        'sys.path.insert(0, scripts)',
        'sys.argv = ["gen", "--sheet", sheet]',
        'runpy.run_path(gen, run_name="__main__")',
      ].join('\n')
      const r = fails([join(SCRIPTS, 'gen_ship_report_1124.py'), SCRIPTS, sheet], code)
      expect(r.status).toBe(2)
      expect(r.stderr).toContain('REFUSED')
      expect(r.stderr).toContain('2026-11-13')
      expect(readdirSync(dir)).toEqual(['2026-11-13-guards.xlsx']) // no report written next to it
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // R1-S2 of the fixed-names PR. bug caught: the 2026-11-24 test above runs the FROZEN generator, so dropping or breaking the CAPTURED_FOR check in
  // the permanent gen_ship_report.py (rewritten with the fixed names, and edited every round) stayed green, and a stale sheet then produced a
  // live-labelled report combining this round's figures with another round's names. It must refuse before reading the sheet or touching the network.
  it('the permanent generator refuses a sheet dated for another round, before the network or any report', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reseed-gen-fixed-'))
    try {
      const sheet = join(dir, '2020-01-01-guards.xlsx')
      const note = join(dir, 'note.html')
      writeFileSync(sheet, 'not a real workbook')
      writeFileSync(note, '<p>synthetic note</p>')
      const code = [
        'import runpy, sys, types',
        'sys.modules["openpyxl"] = types.SimpleNamespace(load_workbook=None)',
        'gen, scripts, sheet, note = sys.argv[1:5]',
        'sys.path.insert(0, scripts)',
        'sys.argv = ["gen", "--sheet", sheet, "--note-file", note]',
        'runpy.run_path(gen, run_name="__main__")',
      ].join('\n')
      const r = fails([join(SCRIPTS, 'gen_ship_report.py'), SCRIPTS, sheet, note], code)
      expect(r.status).toBe(2)
      expect(r.stderr).toContain('REFUSED: these figures were captured from the')
      expect(r.stderr).toContain('2020-01-01')
      expect(readdirSync(dir).sort()).toEqual(['2020-01-01-guards.xlsx', 'note.html']) // no report written next to them
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// #2945 R3-B1 / R4-S1. Failure caught: the report loop over the Assignment-Order fallback list reusing `key` as its loop variable, so the stale-leave sweep after it
// is called with a guard's code instead of the service-role key (it then fails to authenticate and stale leave returns stay open). Needs one fallback entry: an
// empty list never enters the loop.
describe('the stale-leave sweep after the report gets the service-role key', () => {
  it('with one Assignment-Order fallback entry, the sweep still receives the configured key (apply)', () => {
    const ao = { emp_guard_code: '10000', emp_name: 'Alpha, One', sheet_detachment: 'det-old', kept_detachment: 'det-new' }
    const r = run([A()], [[]], true, 1, [], [ao])
    expect(r.out).toContain('Assignment Order after the export')
    expect(r.calls.sweep).toEqual([['http://stub', 'stub', true]])
  })
})

// #2987 R6-B1. Failure caught: an apply against a database that still runs the old import function (its result has no app_status_kept) writing the first chunk
// before the runner notices, so a status changed in the app after the export day is overwritten and the run still exits 0. The runner asks first, read-only,
// and sends no apply call.
describe('an apply is refused when the database lacks the status protection', () => {
  it('with the old RPC result nothing is applied, no run is touched or swept, and the exit code is 1', () => {
    const r = run([A()], [[]], true, 1, [], [], true, 1)
    expect(r.calls.probe).toBe(1)
    expect(r.calls.rpc).toEqual([])
    expect(r.calls.touch).toBe(0)
    expect(r.calls.sweep).toEqual([])
    expect(r.out).toContain('STATUS PROTECTION UNAVAILABLE')
    expect(r.out).toContain('NOTHING WAS APPLIED')
  })
})

// #2956. Failure caught: an apply's licence list and kept-status list printing (and counting) the same guard twice when one chunk matched
// them by previous code (reported under the OLD code, before the rename) and a later chunk matched them by name (reported under the NEW code); and
// the opposite, hiding a different person from the HR list because their code is linked to another guard's by a previous-code claim.
// The first block calls the two key helpers; the last drives the runner's two aggregation loops through the stubbed RPC.
const KEY_DRIVER = [
  'import importlib.util, json, sys, types',
  'sys.modules["openpyxl"] = types.SimpleNamespace(load_workbook=None)',
  'sys.path.insert(0, sys.argv[2])',
  'spec = importlib.util.spec_from_file_location("runner_under_test", sys.argv[1])',
  'm = importlib.util.module_from_spec(spec)',
  'spec.loader.exec_module(m)',
  'case = json.loads(sys.argv[3])',
  'comp = m.build_code_components(case["rows"])',
  'print(json.dumps({"keys": [m.canonical_guard_key(e, comp) for e in case["entries"]]}))',
].join('\n')

function keys(rows: Array<Record<string, unknown>>, entries: Array<Record<string, unknown>>): { keys: unknown[] } {
  const out = execFileSync(PYTHON, ['-c', KEY_DRIVER, join(SCRIPTS, runner), SCRIPTS, JSON.stringify({ rows, entries })], { encoding: 'utf8' })
  return JSON.parse(out.trim().split('\n').pop() as string)
}
const same = (r: { keys: unknown[] }) => JSON.stringify(r.keys[0]) === JSON.stringify(r.keys[1])

describe('the kept / licence lists are deduped by the guard, not by the code a chunk happened to report', () => {
  it('a guard reported under its old code in one chunk and its new code in a later chunk is listed once', () => {
    const r = keys([row('20001', SHEET, ['14600'])], [{ guard_code: '14600', name: SHEET }, { guard_code: '20001', name: SHEET }])
    expect(same(r)).toBe(true)
  })

  it('a chain of renames 10001 -> 20001 -> 30001 for one guard is one key', () => {
    const r = keys(
      [row('20001', SHEET, ['10001']), row('30001', SHEET, ['20001'])],
      [{ guard_code: '10001', name: SHEET }, { guard_code: '30001', name: SHEET }],
    )
    expect(same(r)).toBe(true)
  })

  it('two different people whose codes the sheet links (one row\'s own code is another row\'s previous code) stay two keys', () => {
    const r = keys(
      [row('10001', 'Alpha, One'), row('20001', 'Beta, Two', ['10001'])],
      [{ guard_code: '10001', name: 'Alpha, One' }, { guard_code: '20001', name: 'Beta, Two' }],
    )
    expect(same(r)).toBe(false)
  })

  it('an old code two sheet rows claim does not stop one guard reported under it and under a new code from being one key', () => {
    const r = keys(
      [row('20001', SHEET, ['14600']), row('20002', 'Other, Two', ['14600'])],
      [{ guard_code: '14600', name: SHEET }, { guard_code: '20001', name: SHEET }],
    )
    expect(same(r)).toBe(true)
  })

  it('an old code two sheet rows claim does not merge two guards with different names', () => {
    const r = keys(
      [row('20001', SHEET, ['14600']), row('20002', 'Other, Two', ['14600'])],
      [{ guard_code: '20001', name: SHEET }, { guard_code: '20002', name: 'Other, Two' }],
    )
    expect(same(r)).toBe(false)
  })

  it('an entry without a guard code falls back to its name', () => {
    const r = keys([row('20001', SHEET, ['14600'])], [{ name: 'No Code, Pat' }, { guard_code: '', name: 'No Code, Pat' }])
    expect(r.keys).toEqual(['No Code, Pat', 'No Code, Pat'])
  })

  // bug caught: a codeless employee in the licence / kept lists printed no identifier at all once names were removed
  it('a licence or kept entry with no guard code is identified by its employee id, not left blank', () => {
    const r = run(
      [A()],
      [[]],
      true,
      1,
      [],
      [],
      false,
      0,
      [{ licence: [{ guard_code: null, employee_id: 'emp-0001', name: SHEET, employee_type: 'SG', state: 'active' }], kept: [{ guard_code: null, employee_id: 'emp-0002', name: SHEET, sheet_status: 'on_duty', app_status: 'leave', changed_on: '2026-12-01' }] }],
    )
    expect(r.out.split('\n').filter((l) => l.includes('licence expired / no date'))[0]).toContain('employee emp-0001')
    expect(r.out.split('\n').filter((l) => l.includes('changed 2026-12-01'))[0]).toContain('employee emp-0002')
    expect(r.out).not.toContain(SHEET)
  })

  // bug caught: several codeless licence entries that match no employee all printed "-", so they could not be told apart or found in the sheet
  it('two codeless licence entries that match no employee print their own sheet rows, and a row-less one prints an explicit label', () => {
    const lic = (name: string) => ({ guard_code: null, employee_id: null, name, employee_type: 'SG', state: 'active' })
    const r = run(
      [A(), row('', 'Delta, Four', [], 57), row('', 'Echo, Five', [], 61)],
      [[]],
      false,
      1,
      [emp('10000', 'Alpha, One'), { guard_code: '', full_name: 'Delta, Four' }, { guard_code: '', full_name: 'Echo, Five' }],
      [],
      false,
      0,
      [{ licence: [lic('Delta, Four'), lic('Echo, Five'), lic('Zulu, Nine')] }],
    )
    const lines = r.out.split('\n').filter((l) => l.includes('licence expired / no date'))
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('sheet row 57')
    expect(lines[1]).toContain('sheet row 61')
    expect(lines[2]).toContain('unmatched, no code')
    expect(r.out).not.toContain('Delta')
  })

  // bug caught: two codeless sheet rows with one name where only the second is on a posting status: the entry was labelled with the FIRST row's
  // number and HR looked at the wrong record. Every candidate row is printed, marked uncertain.
  it('a licence entry whose name two codeless sheet rows share prints both candidate rows, not a guess', () => {
    const lic = (name: string) => ({ guard_code: null, employee_id: null, name, employee_type: 'SG', state: 'active' })
    const r = run(
      [A(), row('', 'Delta, Four', [], 57), row('', 'Delta, Four', [], 61)],
      [[]],
      false,
      1,
      [emp('10000', 'Alpha, One'), { guard_code: '', full_name: 'Delta, Four' }],
      [],
      false,
      0,
      [{ licence: [lic('Delta, Four')] }],
    )
    const lines = r.out.split('\n').filter((l) => l.includes('licence expired / no date'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('sheet rows 57/61?')
    expect(lines[0]).not.toContain('Delta')
  })

  it('the printed report lists and counts a guard once in both lists when two chunks report it under its old and its new code', () => {
    const lic = (guard_code: string) => ({ guard_code, name: SHEET, employee_type: 'SG', state: 'active', licence_expiry_date: '2026-01-01' })
    const kept = (guard_code: string) => ({ guard_code, name: SHEET, sheet_status: 'on_duty', app_status: 'leave', changed_on: '2026-12-01' })
    const r = run(
      [A(), Q()],
      [[]],
      true,
      1,
      [],
      [],
      false,
      0,
      [
        { licence: [lic('14600')], kept: [kept('14600')] },
        { licence: [lic('20001')], kept: [kept('20001')] },
      ],
    )
    expect(r.out).toContain('1 person(s) expired / no licence date')
    expect(r.out).toContain('1 guard(s) keep the app')
    expect(r.out.split('\n').filter((l) => l.includes('licence expired / no date'))).toHaveLength(1)
    // bug caught: the licence and kept lists printing the person's name and the licence expiry date (identified by guard code alone now)
    expect(r.out).not.toContain(SHEET)
    expect(r.out).not.toContain('2026-01-01')
    expect(r.out.split('\n').filter((l) => l.includes('changed 2026-12-01'))).toHaveLength(1)
  })

  it.each([
    ['14600 before 20001', ['14600', '20001']],
    ['20001 before 14600', ['20001', '14600']],
  ])('an earlier chunk listing 20001 and a later one returning both namesakes (%s) prints 14600 and 20001, not 20001 twice', (_label, order) => {
    const lic = (guard_code: string) => ({ guard_code, name: SHEET, employee_type: 'SG', state: 'active', licence_expiry_date: '2026-01-01' })
    const kept = (guard_code: string) => ({ guard_code, name: SHEET, sheet_status: 'on_duty', app_status: 'leave', changed_on: '2026-12-01' })
    const r = run(
      [A(), Q()],
      [[]],
      true,
      1,
      [],
      [],
      false,
      0,
      [
        { licence: [lic('20001')], kept: [kept('20001')] },
        { licence: order.map(lic), kept: order.map(kept) },
      ],
    )
    expect(r.out).toContain('2 person(s) expired / no licence date')
    expect(r.out).toContain('2 guard(s) keep the app')
    for (const marker of ['licence expired / no date', 'changed 2026-12-01']) {
      const lines = r.out.split('\n').filter((l) => l.includes(marker))
      expect(lines).toHaveLength(2)
      expect(lines.filter((l) => l.trimStart().startsWith('20001'))).toHaveLength(1)
      expect(lines.filter((l) => l.trimStart().startsWith('14600'))).toHaveLength(1)
    }
  })

  it('a dry run lists two different codes as two people even when the sheet links them (nothing is renamed)', () => {
    const lic = (guard_code: string) => ({ guard_code, name: SHEET, employee_type: 'SG', state: 'active', licence_expiry_date: '2026-01-01' })
    const kept = (guard_code: string) => ({ guard_code, name: SHEET, sheet_status: 'on_duty', app_status: 'leave', changed_on: '2026-12-01' })
    const r = run([A(), Q()], [[]], false, 1, [], [], false, 0, [
      { licence: [lic('14600')], kept: [kept('14600')] },
      { licence: [lic('20001')], kept: [kept('20001')] },
    ])
    expect(r.out).toContain('2 person(s) expired / no licence date')
    expect(r.out).toContain('2 guard(s) keep the app')
    expect(r.out.split('\n').filter((l) => l.includes('licence expired / no date'))).toHaveLength(2)
    expect(r.out.split('\n').filter((l) => l.includes('changed 2026-12-01'))).toHaveLength(2)
  })

  // Failure caught: an id-keyed entry is a singleton in every chunk, so "the chunk with more entries wins" never replaced it and the report kept the pre-rename code (R1-B4).
  it('an apply where chunk 1 lists A under 10001 and chunk 2 lists A under 20001 plus a namesake B under 30001 shows 20001 and 30001, not 10001 twice', () => {
    const ids: Record<string, string> = { '10001': 'emp-A', '20001': 'emp-A', '30001': 'emp-B' }
    const lic = (guard_code: string) => ({ guard_code, employee_id: ids[guard_code], name: SHEET, employee_type: 'SG', state: 'active', licence_expiry_date: '2026-01-01' })
    const kept = (guard_code: string) => ({ guard_code, employee_id: ids[guard_code], name: SHEET, sheet_status: 'on_duty', app_status: 'leave', changed_on: '2026-12-01' })
    const r = run([row('20001', SHEET, ['10001']), row('30001', SHEET, ['20001'])], [[]], true, 1, [], [], false, 0, [
      { licence: [lic('10001')], kept: [kept('10001')] },
      { licence: [lic('20001'), lic('30001')], kept: [kept('20001'), kept('30001')] },
    ])
    expect(r.out).toContain('2 person(s) expired / no licence date')
    expect(r.out).toContain('2 guard(s) keep the app')
    for (const marker of ['licence expired / no date', 'changed 2026-12-01']) {
      const lines = r.out.split('\n').filter((l) => l.includes(marker))
      expect(lines.map((l) => l.trimStart().slice(0, 5)).sort()).toEqual(['20001', '30001'])
    }
  })

  // Failure caught: a guard the sheet files at a store that an earlier-chunk-to-later-chunk merge deleted wrote the dead store id and aborted the chunk on its foreign key (R1-B1).
  it('a store merged away between two chunks is sent as no store in the later chunk, like a fresh run would resolve it', () => {
    const at = (code: string, det: string) => ({ ...row(code, `Name ${code}`), detachment_id: det })
    const r = run([at('10000', 'det-A'), at('30000', 'det-A'), at('40000', 'det-B')], [[]], true, 1, [], [], false, 0, [], [
      [{ id: 'det-A' }, { id: 'det-B' }], // pre-run read: both stores exist
      [{ id: 'det-B' }], // before chunk 2: det-A was merged into det-B and deleted
    ])
    expect(r.calls.det).toEqual([['det-A'], [''], ['det-B']])
  })

  // Failure caught: a guard code that changes hands between two chunks (A inserted under 30000, recoded; B then takes 30000) deleted A's licence warning because the later
  // entry had the same code (R2-B3). The RPC now lists an inserted guard with its id, so both are kept; the same id reported twice is still one person.
  it('an apply where chunk 1 inserts guard A under 30000 and chunk 2 reports a different employee B under 30000 lists both; the same employee twice is one', () => {
    const lic = (employee_id: string) => ({ guard_code: '30000', employee_id, name: SHEET, employee_type: 'SG', state: 'active', licence_expiry_date: '' })
    const two = run([A(), R()], [[]], true, 1, [], [], false, 0, [{ licence: [lic('emp-A')] }, { licence: [lic('emp-B')] }])
    expect(two.out).toContain('2 person(s) expired / no licence date')
    expect(two.out.split('\n').filter((l) => l.trimStart().startsWith('30000'))).toHaveLength(2)
    const one = run([A(), R()], [[]], true, 1, [], [], false, 0, [{ licence: [lic('emp-9')] }, { licence: [lic('emp-9')] }])
    expect(one.out).toContain('1 person(s) expired / no licence date')
  })

  it('a guard whose entry a later chunk replaced is not printed again as one the RPC did not list (Assignment Order)', () => {
    const lic = (guard_code: string) => ({ guard_code, name: SHEET, employee_type: 'SG', state: 'active', licence_expiry_date: '2026-01-01' })
    const kept = (guard_code: string) => ({ guard_code, name: SHEET, sheet_status: 'on_duty', app_status: 'leave', changed_on: '2026-12-01' })
    const ao = { emp_guard_code: '10001', emp_name: SHEET, sheet_detachment: 'det-old', kept_detachment: 'det-new' }
    const r = run([row('20001', SHEET, ['10001']), row('30001', SHEET, ['20001'])], [[]], true, 1, [], [ao], false, 0, [
      { licence: [lic('10001')], kept: [kept('10001')] },
      { licence: [lic('20001'), lic('30001')], kept: [kept('20001'), kept('30001')] },
    ])
    expect(r.out).not.toContain('the RPC did not list this guard')
    // the Assignment Order's sheet and app stores are still shown, once, with wording that matches what happened
    // (the stub's detachment list is empty, so both stores print as '-')
    const storeLines = r.out.split('\n').filter((l) => l.trimStart().startsWith('10001') && l.includes('app at preflight'))
    expect(storeLines).toHaveLength(1)
    expect(storeLines[0]).toContain('listed above under another code')
  })

  it('a namesake listed by an earlier chunk does not hide the two a later chunk proves', () => {
    const lic = (guard_code: string) => ({ guard_code, name: SHEET, employee_type: 'SG', state: 'active', licence_expiry_date: '2026-01-01' })
    const kept = (guard_code: string) => ({ guard_code, name: SHEET, sheet_status: 'on_duty', app_status: 'leave', changed_on: '2026-12-01' })
    const r = run(
      [A(), Q()],
      [[]],
      true,
      1,
      [],
      [],
      false,
      0,
      [
        { licence: [lic('14600')], kept: [kept('14600')] },
        { licence: [lic('14600'), lic('20001')], kept: [kept('14600'), kept('20001')] },
      ],
    )
    expect(r.out).toContain('2 person(s) expired / no licence date')
    expect(r.out).toContain('2 guard(s) keep the app')
    expect(r.out.split('\n').filter((l) => l.includes('licence expired / no date'))).toHaveLength(2)
    expect(r.out.split('\n').filter((l) => l.includes('changed 2026-12-01'))).toHaveLength(2)
  })

  // #3166. Failure caught: two different employees with the same name and sheet-linked codes, each proven by a DIFFERENT chunk of an apply, printed (and counted) as one
  // person in the HR licence list and the kept report: the HR list then misses a guard whose licence is expired.
  it('two same-name employees with sheet-linked codes reported by two different chunks, each with its own employee_id, are both listed and counted', () => {
    const lic = (guard_code: string, employee_id: string) => ({ guard_code, employee_id, name: SHEET, employee_type: 'SG', state: 'active', licence_expiry_date: '2026-01-01' })
    const kept = (guard_code: string, employee_id: string) => ({ guard_code, employee_id, name: SHEET, sheet_status: 'on_duty', app_status: 'leave', changed_on: '2026-12-01' })
    const r = run([A(), Q()], [[]], true, 1, [], [], false, 0, [
      { licence: [lic('14600', 'emp-1')], kept: [kept('14600', 'emp-1')] },
      { licence: [lic('20001', 'emp-2')], kept: [kept('20001', 'emp-2')] },
    ])
    expect(r.out).toContain('2 person(s) expired / no licence date')
    expect(r.out).toContain('2 guard(s) keep the app')
    expect(r.out.split('\n').filter((l) => l.includes('licence expired / no date'))).toHaveLength(2)
    expect(r.out.split('\n').filter((l) => l.includes('changed 2026-12-01'))).toHaveLength(2)
  })

  // Failure caught: keying by the id breaking the rename dedupe: the SAME employee (same id) reported under its old code, then under its new one, printed twice.
  it('one employee_id reported under its old code by one chunk and its new code by the next is listed once', () => {
    const lic = (guard_code: string) => ({ guard_code, employee_id: 'emp-1', name: SHEET, employee_type: 'SG', state: 'active', licence_expiry_date: '2026-01-01' })
    const r = run([A(), Q()], [[]], true, 1, [], [], false, 0, [{ licence: [lic('14600')], kept: [] }, { licence: [lic('20001')], kept: [] }])
    expect(r.out).toContain('1 person(s) expired / no licence date')
    expect(r.out.split('\n').filter((l) => l.includes('licence expired / no date'))).toHaveLength(1)
  })

  // Failure caught: an entry with a null employee_id (a sheet row that matched nobody, or an older RPC without the key) no longer deduping as #2956 / #3159 do.
  it('an entry whose employee_id is null or absent is keyed by its code and name exactly as before', () => {
    const r = keys([row('20001', SHEET, ['14600'])], [
      { guard_code: '14600', name: SHEET, employee_id: null },
      { guard_code: '20001', name: SHEET },
    ])
    expect(same(r)).toBe(true)
  })

  it('two employees with the same name and sheet-linked codes returned by ONE chunk are both listed and counted', () => {
    const lic = (guard_code: string) => ({ guard_code, name: SHEET, employee_type: 'SG', state: 'active', licence_expiry_date: '2026-01-01' })
    const kept = (guard_code: string) => ({ guard_code, name: SHEET, sheet_status: 'on_duty', app_status: 'leave', changed_on: '2026-12-01' })
    const r = run([Q()], [[]], true, 1, [], [], false, 0, [{ licence: [lic('14600'), lic('20001')], kept: [kept('14600'), kept('20001')] }])
    expect(r.out).toContain('2 person(s) expired / no licence date')
    expect(r.out).toContain('2 guard(s) keep the app')
    expect(r.out.split('\n').filter((l) => l.includes('licence expired / no date'))).toHaveLength(2)
    expect(r.out.split('\n').filter((l) => l.includes('changed 2026-12-01'))).toHaveLength(2)
  })
})
