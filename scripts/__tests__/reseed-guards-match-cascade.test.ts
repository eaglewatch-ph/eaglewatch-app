// Issue #1804: the two production safety guards in the newest reseed parser
// (`suppress_stale_exit_dates`, `suppress_app_reassigned_detachments`) must find a sheet row's employee
// with the RPC's match cascade (detachment_aliases.match_employee over fetch_employee_index(rpc_order=True)):
// direct code, then the highest held prev_code, then the OLDEST created_at employee for the name. Before
// the fix each guard matched by code then name only, with first-by-id name ties, so a guard whose code was
// bumped (old code in prev_codes) and whose name changed was never found and the guard silently did nothing.
// Same offline mechanism as reseed-unconfirmed-aliases.test.ts: Python stdlib only, openpyxl stubbed, the
// module's `http_get` replaced by an in-memory PostgREST stand-in. No network, no Supabase.
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const SCRIPTS = join(__dirname, '..')
const PYTHON = existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3'

function newest(prefix: string): string {
  const re = new RegExp(`^${prefix}(\\d{4}_\\d{2}_\\d{2})\\.py$`)
  const hits = readdirSync(SCRIPTS).filter((f) => re.test(f)).sort()
  if (hits.length === 0) throw new Error(`no ${prefix}*.py in scripts/`)
  return hits[hits.length - 1]
}

const parser = newest('reseed_employees_from_xls_')

const DRIVER = [
  'import importlib.util, io, contextlib, json, sys, types',
  'from pathlib import Path',
  'sys.modules["openpyxl"] = types.SimpleNamespace(load_workbook=None)',
  'spec = importlib.util.spec_from_file_location("parser_under_test", sys.argv[1])',
  'p = importlib.util.module_from_spec(spec)',
  'spec.loader.exec_module(p)',
  'p.XLSX_PATH = Path("2026-11-01-guards-profiling-recomputed.xlsx")',
  'STATE = {}',
  'def http_get(url, key, path):',
  '    table = path.split("?", 1)[0]',
  '    q = dict(kv.split("=", 1) for kv in path.split("?", 1)[1].split("&") if "=" in kv)',
  '    if int(q.get("offset", "0")) > 0:',
  '        return []',
  '    rows = list(STATE.get(table, []))',
  '    order = q.get("order", "id")',
  '    if order == "created_at,id":',
  '        rows.sort(key=lambda r: (r["created_at"], r["id"]))',
  '    elif order == "id":',
  '        rows.sort(key=lambda r: r["id"])',
  '    return rows',
  'p.http_get = http_get',
  'def emp(id, code, name, created, det=None, status="active"):',
  '    return {"id": id, "guard_code": code, "full_name": name, "created_at": created,',
  '            "detachment_id": det, "status": status}',
  'def episode(emp_id, start):',
  '    return {"employee_id": emp_id, "start_date": start}',
  'def ao(guard_id, det):',
  '    return {"guard_id": guard_id, "detachment_id": det, "effective_date": "2026-11-03",',
  '            "created_at": "2026-11-03T01:00:00+00:00", "review_status": "approved",',
  '            "movement_type": "assignment_order", "submitted_by": "11111111-1111-1111-1111-111111111111"}',
  'def stale_row(code, name, prevs):',
  '    return {"guard_code": code, "name": name, "prev_codes": prevs, "status": "resigned",',
  '            "date_resigned": "2020-01-06", "date_dismissed": None, "date_backed_out": None, "awol_date": None}',
  'def det_row(code, name, prevs):',
  '    return {"guard_code": code, "name": name, "prev_codes": prevs, "detachment_id": "D1"}',
  'def quiet(fn, *a):',
  '    with contextlib.redirect_stdout(io.StringIO()):',
  '        return fn(*a)',
  'def run_stale(employees, episodes, row):',
  '    STATE.clear(); STATE["employees"] = employees; STATE["employee_employment_episodes"] = episodes',
  '    sup = quiet(p.suppress_stale_exit_dates, [row], "u", "k")',
  '    return {"suppressed": len(sup), "status": row["status"]}',
  'def run_reassign(employees, movements, row):',
  '    STATE.clear(); STATE["employees"] = employees; STATE["guard_movement_reports"] = movements',
  '    sup = quiet(p.suppress_app_reassigned_detachments, [row], "u", "k")',
  '    return {"suppressed": len(sup), "detachment_id": row["detachment_id"]}',
  'out = {}',
  '# (a) new code, old code in prev_codes, CHANGED name: only the prev_code step finds the employee.',
  'out["stale_a"] = run_stale([emp("e1", "G-OLD", "Old Name", "2025-01-01")], [episode("e1", "2026-07-27")],',
  '                           stale_row("G-NEW", "Changed Name", ["G-OLD"]))',
  'out["reassign_a"] = run_reassign([emp("e1", "G-OLD", "Old Name", "2025-01-01", det="D2")], [ao("e1", "D2")],',
  '                                 det_row("G-NEW", "Changed Name", ["G-OLD"]))',
  '# (b) two employees share the name; the OLDEST created_at (e2, higher id) wins, not the lowest id (e1).',
  'dup = [emp("e1", "G-1", "Dup Name", "2026-02-01", det="D3"), emp("e2", "G-2", "Dup Name", "2025-01-01", det="D2")]',
  'out["stale_b"] = run_stale(dup, [episode("e2", "2026-07-27")], stale_row("G-UNKNOWN", "Dup Name", []))',
  'out["reassign_b"] = run_reassign(dup, [ao("e2", "D2")], det_row("G-UNKNOWN", "Dup Name", []))',
  '# (c) the row code is held by A while a prev_code is held by B: direct wins.',
  'two = [emp("eA", "G-A", "Person A", "2025-01-01", det="D2"), emp("eB", "G-B", "Person B", "2025-01-02", det="D3")]',
  'out["stale_c"] = run_stale(two, [episode("eA", "2026-07-27"), episode("eB", "2020-01-01")],',
  '                           stale_row("G-A", "Person B", ["G-B"]))',
  'out["reassign_c"] = run_reassign(two, [ao("eA", "D2")], det_row("G-A", "Person B", ["G-B"]))',
  'print(json.dumps(out))',
].join('\n')

type Stale = { suppressed: number; status: string | null }
type Reassign = { suppressed: number; detachment_id: string | null }
const out = JSON.parse(
  execFileSync(PYTHON, ['-c', DRIVER, join(SCRIPTS, parser)], { encoding: 'utf8' }),
) as Record<string, Stale & Reassign>

describe('suppress_stale_exit_dates — RPC match cascade (#1804)', () => {
  it('(a) finds the guard through prev_codes when the code and name both changed', () => {
    expect(out.stale_a).toEqual({ suppressed: 1, status: null })
  })
  it('(b) a name tie resolves to the OLDEST created_at employee, not the lowest id', () => {
    expect(out.stale_b).toEqual({ suppressed: 1, status: null })
  })
  it('(c) a code held by A beats a prev_code held by B', () => {
    expect(out.stale_c).toEqual({ suppressed: 1, status: null })
  })
})

describe('suppress_app_reassigned_detachments — RPC match cascade (#1804)', () => {
  it('(a) keeps the AO-protected placement through prev_codes when the code and name both changed', () => {
    expect(out.reassign_a).toEqual({ suppressed: 1, detachment_id: null })
  })
  it('(b) a name tie resolves to the OLDEST created_at employee, not the lowest id', () => {
    expect(out.reassign_b).toEqual({ suppressed: 1, detachment_id: null })
  })
  it('(c) a code held by A beats a prev_code held by B', () => {
    expect(out.reassign_c).toEqual({ suppressed: 1, detachment_id: null })
  })
})

// The roster import keeps a contact number / civil status a guard confirmed in ewiapp, and saves what the OLD SITE said. For that the payload row
// carries the sheet's raw cells next to the parsed values. Failure caught: the raw cell lost or "cleaned" (so the saved copy and the sticky
// comparison read the parsed value instead of the old site's text), an "N/A" cell saved as if blank, or the parsed civil status / first-number rule changing by accident.
const RAW_DRIVER = [
  'import importlib.util, json, sys, types',
  'from pathlib import Path',
  'class WS:',
  '    def __init__(s, rows): s.rows = rows',
  '    def iter_rows(s, min_row=1, values_only=True): return iter(s.rows)',
  'class WB:',
  '    def __init__(s, rows): s.active = WS(rows)',
  'rows = []',
  'spec = importlib.util.spec_from_file_location("p", sys.argv[1])',
  'sys.modules["openpyxl"] = types.SimpleNamespace(load_workbook=lambda path, **k: WB(rows))',
  'p = importlib.util.module_from_spec(spec); spec.loader.exec_module(p)',
  'p.XLSX_PATH = Path("2026-11-01-x.xlsx"); p.require_sheet = lambda x: x',
  'H = p.REQUIRED_HEADERS',
  'cells = {"Guard Name": "Test Guard A", "Guard Code": "9001", "Civil Status": "Live-in", "Contact Number": "0900 111 2222, 0900 333 4444",',
  '         "Current Address (complete)": "  1 Test Street ", "Current Address (city only)": "Testville", "ATM Number": "ATM-0"}',
  'cells2 = {"Guard Name": "Test Guard B", "Guard Code": "9002", "Civil Status": "N/A", "Latest Contact": "Unknown", "Contact Number": "n/a",',
  '          "Current Address (complete)": "  ", "Current Address (city only)": "-", "ATM Number": "ATM-1"}',
  'rows.extend([H, [cells.get(h) for h in H], [cells2.get(h) for h in H]])',
  'out = p.load_rows(p.DetachmentResolver([]))',
  'sent = p._row_to_json(out[0]); sent2 = p._row_to_json(out[1])',
  'print(json.dumps({"civil_status": out[0]["civil_status"], "contact_number": out[0]["contact_number"],',
  '                  "old": {k: sent[k] for k in sent if k.startswith("old_site_")},',
  '                  "old2": {k: sent2[k] for k in sent2 if k.startswith("old_site_")}}))',
].join('\n')

describe('load_rows — the old site\'s raw cells travel with the parsed values', () => {
  const raw = JSON.parse(
    execFileSync(PYTHON, ['-c', RAW_DRIVER, join(SCRIPTS, parser)], { encoding: 'utf8' }).trim().split('\n').pop()!,
  ) as { civil_status: string | null; contact_number: string | null; old: Record<string, string>; old2: Record<string, string> }

  it('parsed values are unchanged: "Live-in" parses to nothing, and the contact is the first number', () => {
    expect(raw.civil_status).toBeNull()
    expect(raw.contact_number).toBe('0900 111 2222')
  })
  it('the payload row carries the stripped raw cells: the whole contact cell, "Live-in", the street and city; an empty cell is sent as ""', () => {
    expect(raw.old).toEqual({
      old_site_contact: '0900 111 2222, 0900 333 4444',
      old_site_civil_status: 'Live-in',
      old_site_street: '1 Test Street',
      old_site_city: 'Testville',
    })
  })
  it('a no-value spelling ("N/A", "Unknown", "-") is kept as written, never turned into an empty cell; a blank cell stays empty; the contact keeps the first non-blank cell', () => {
    expect(raw.old2).toEqual({
      old_site_contact: 'Unknown',
      old_site_civil_status: 'N/A',
      old_site_street: '',
      old_site_city: '-',
    })
  })
})
