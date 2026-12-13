// The guard-roster reseed is copy-bumped by date every round
// (reseed_employees_from_xls_YYYY_MM_DD.py + reseed_run_chunked_YYYY_MM_DD.py).
// Round 16 found that the parser module's own main() documented `--apply` while
// missing three protections only the chunked runner performs — net_worth-zero
// protection (~33 real declarations zeroed per round), the codeless-unmatched
// drop (inserts duplicate people) and the stale-leave sweep. It now refuses
// `--apply` with exit 2, and the runner is the ONLY apply path.
//
// A refusal that lives only in one dated file is one careless copy away from
// being lost, so these tests pin it on whichever round is NEWEST: they fail
// the moment a new round drops the refusal, drops a runner protection, or
// pairs a runner with a different round's parser.
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const SCRIPTS = join(__dirname, '..')

function newest(prefix: string): { file: string; date: string } {
  const re = new RegExp(`^${prefix}(\\d{4}_\\d{2}_\\d{2})\\.py$`)
  const hits = readdirSync(SCRIPTS)
    .map((f) => ({ file: f, m: re.exec(f) }))
    .filter((x): x is { file: string; m: RegExpExecArray } => x.m !== null)
    .map(({ file, m }) => ({ file, date: m[1] }))
    .sort((a, b) => a.date.localeCompare(b.date))
  if (hits.length === 0) throw new Error(`no ${prefix}*.py in scripts/`)
  return hits[hits.length - 1]
}

const parser = newest('reseed_employees_from_xls_')
const runner = newest('reseed_run_chunked_')
const parserSrc = readFileSync(join(SCRIPTS, parser.file), 'utf8')
const runnerSrc = readFileSync(join(SCRIPTS, runner.file), 'utf8')

// Index of the refusal block inside main(), or -1. The block must test
// args.apply, name the refusal, and exit non-zero before anything else runs.
function refusalIndex(src: string): number {
  const mainAt = src.indexOf('\ndef main(')
  if (mainAt < 0) return -1
  const body = src.slice(mainAt)
  const m = /\n\s+if args\.apply:\n(?:[^\n]*\n){0,12}?\s+return 2\b/.exec(body)
  if (!m || !m[0].includes('REFUSED')) return -1
  return mainAt + m.index
}

describe('roster reseed — the chunked runner is the only apply path', () => {
  it(`newest parser (${parser.file}) refuses --apply before it can call the RPC`, () => {
    const at = refusalIndex(parserSrc)
    expect(at, 'main() lost its `if args.apply: … REFUSED … return 2` block').toBeGreaterThan(-1)
    const rpcCall = parserSrc.indexOf('call_rpc(', parserSrc.indexOf('\ndef main('))
    expect(rpcCall, 'main() no longer calls call_rpc — update this test').toBeGreaterThan(-1)
    expect(at).toBeLessThan(rpcCall)
  })

  it('newest runner is the same round as the newest parser and imports it', () => {
    expect(runner.date, `bump ${runner.file} alongside ${parser.file}`).toBe(parser.date)
    expect(runnerSrc).toMatch(
      new RegExp(`MOD_PATH = ROOT / "scripts" / "${parser.file.replace(/\./g, '\\.')}"`),
    )
  })

  it('newest runner still performs the three protections the parser lacks', () => {
    // net_worth-zero protection (owner decision 2026-07-03)
    expect(runnerSrc).toMatch(/float\(x\["net_worth"\]\) == 0:\s*\n\s*x\["net_worth"\] = None/)
    // codeless shadow + codeless-unmatched drop (2026-08-12 / advisor-flagged)
    expect(runnerSrc).toContain('r.drop_codeless_shadow_rows(rows)')
    expect(runnerSrc).toMatch(/skipped_codeless = \[/)
    // stale-leave sweep, actually invoked (not just defined)
    expect(runnerSrc).toContain('rpc/close_stale_leave_returns')
    expect(runnerSrc).toMatch(/\n\s+run_stale_leave_sweep\(url, key, args\.apply\)/)
  })
})

describe('refusalIndex (control shapes)', () => {
  const HEAD = 'x = 1\n\ndef main() -> int:\n    args = ap.parse_args()\n'
  it('finds the round-16 shape', () => {
    const src = HEAD + '    if args.apply:\n        print(\n            "REFUSED: no",\n        )\n        return 2\n'
    expect(refusalIndex(src)).toBeGreaterThan(-1)
  })
  it('rejects a block that exits zero', () => {
    const src = HEAD + '    if args.apply:\n        print("REFUSED")\n        return 0\n'
    expect(refusalIndex(src)).toBe(-1)
  })
  it('rejects a block without the REFUSED message (e.g. an apply branch)', () => {
    const src = HEAD + '    if args.apply:\n        do_apply()\n        return 2\n'
    expect(refusalIndex(src)).toBe(-1)
  })
  it('rejects a refusal that sits outside main()', () => {
    const src = '    if args.apply:\n        print("REFUSED")\n        return 2\n' + HEAD
    expect(refusalIndex(src)).toBe(-1)
  })
})

// Deployment Statistics (Rev 3 F2): the owner-run import records each run with
// begin_roster_import_run / finish_roster_import_run, so the statistics know exactly when a run
// started and ended. The wrapper lives in scripts/reseed_import_run.py (its own self-test covers
// the behaviour: dry run never calls either, a missing function warns and carries on, another begin
// error aborts before a chunk, finish runs even when a chunk raises). A dated runner is copied
// every round, so these pin the wiring on whichever runner is NEWEST: the with-block must open
// before the first chunk and still be open for the stale-leave sweep.
// Lines of the first `with import_run.tracked_import_run(...)` block, by index into `lines`.
function trackedBlock(src: string): { start: number; end: number; lines: string[] } | null {
  const lines = src.split('\n')
  const start = lines.findIndex((l) => /^\s*with\s+import_run\.tracked_import_run\(/.test(l))
  if (start < 0) return null
  const indent = lines[start].length - lines[start].trimStart().length
  let end = start
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim() === '') continue
    if (lines[i].length - lines[i].trimStart().length <= indent) break
    end = i
  }
  return { start, end, lines }
}

describe('roster reseed — the newest runner records the import run', () => {
  const block = trackedBlock(runnerSrc)

  it('wraps the chunk loop and the stale-leave sweep in tracked_import_run, apply-only', () => {
    expect(block, `${runner.file} lost its \`with import_run.tracked_import_run(...)\` block`).not.toBeNull()
    const b = block!
    expect(b.lines[b.start]).toMatch(/tracked_import_run\(url, key, args\.apply, export_day=EXPORT_DAY, accept_run_id=args\.accept_run\)/)
    const inside = b.lines.slice(b.start + 1, b.end + 1).join('\n')
    expect(inside).toContain('r.call_rpc(url, key, batch, args.apply, export_day=EXPORT_DAY, import_run_id=run_id)')
    expect(inside).toMatch(/\n\s+run_stale_leave_sweep\(url, key, args\.apply\)/)
    // the sweep is the LAST thing inside the run, so its writes sit inside the run's span
    expect(b.lines[b.end].trim()).toBe('run_stale_leave_sweep(url, key, args.apply)')
  })

  it('opens the run only after the read-only preparation, before the first write', () => {
    const b = block!
    const head = b.lines.slice(0, b.start).join('\n')
    expect(head).toContain('suppress_stale_exit_dates(rows, url, key)')
    // the only RPC call before the run opens is the read-only question an apply asks first (p_apply False, #2987 R6-B1): no call that can write
    expect(head.match(/r\.call_rpc\([^\n]*/g) ?? []).toEqual(['r.call_rpc(url, key, payload[:args.chunk], False, export_day=EXPORT_DAY)'])
  })

  it('turns an aborted begin into a non-zero exit before any chunk', () => {
    expect(runnerSrc).toMatch(
      /except import_run\.ImportRunError as e:\n\s+sys\.exit\(f"ABORTED before any chunk was applied/,
    )
  })

  it('imports the shared wrapper, which still calls both database functions', () => {
    expect(runnerSrc).toMatch(/\nimport reseed_import_run as import_run\b/)
    const helper = readFileSync(join(SCRIPTS, 'reseed_import_run.py'), 'utf8')
    expect(helper).toContain('BEGIN_RPC = "begin_roster_import_run"')
    expect(helper).toContain('FINISH_RPC = "finish_roster_import_run"')
    // finish sits in a finally, so it also runs when a chunk raises, and it is told the outcome (R1-B1): a block that raised
    // closes the run as FAILED, which the statistics need so a failed run is not taken for a coverage-window boundary
    expect(helper).toMatch(
      /try:\n\s+yield run_id\n\s+except BaseException:\n\s+ok = False\n\s+raise\n\s+finally:\n\s+(?:closed = )?finish_roster_import_run\([^\n]*\bok=ok\)/,
    )
  })

  it('has a block shape the finder can tell apart (control shapes)', () => {
    const ok = 'def main():\n    with import_run.tracked_import_run(u, k, a):\n        step()\n\n        last()\n    after()\n'
    const b = trackedBlock(ok)!
    expect(b.lines.slice(b.start + 1, b.end + 1).map((l) => l.trim()).filter(Boolean)).toEqual(['step()', 'last()'])
    expect(trackedBlock('def main():\n    step()\n')).toBeNull()
  })
})

// Deployment Statistics PR 3 ([F4], [R3], [X3]): the NEWEST runner also stamps the run's last activity after each
// chunk it committed (touch_roster_import_run, retried and never fatal), so a run that is closed as stale ends where its
// work ended; and it prints how many returns to duty the import filed. A dated runner is copy-bumped every round, so these
// pin the wiring on whichever runner is NEWEST (the shared helper's own self-test covers the retry and the non-fatal rules).
describe('roster reseed — the newest runner touches the run and reports the returns it filed', () => {
  const block = trackedBlock(runnerSrc)!
  const inside = block.lines.slice(block.start + 1, block.end + 1).join('\n')
  const callAt = inside.indexOf('res = r.call_rpc(url, key, batch, args.apply, export_day=EXPORT_DAY, import_run_id=run_id)')
  const touchCall = /\n(\s+)if args\.apply:\n(?:\s+#[^\n]*\n)*\s+import_run\.touch_roster_import_run\(url, key, run_id\)\n/.exec(inside)

  it('binds the run id from tracked_import_run', () => {
    expect(block.lines[block.start]).toMatch(/tracked_import_run\(url, key, args\.apply, export_day=EXPORT_DAY, accept_run_id=args\.accept_run\) as run_id:\s*$/)
  })

  it('touches the run once per committed APPLY chunk: right after the chunk call, inside the chunk loop, apply-only', () => {
    expect(callAt, 'the chunk call moved').toBeGreaterThan(-1)
    expect(touchCall, `${runner.file} lost its \`if args.apply: … touch_roster_import_run(url, key, run_id)\` after the chunk`).not.toBeNull()
    // after the chunk call (a call that raised never reaches it) and before the chunk's results are folded in
    expect(touchCall!.index).toBeGreaterThan(callAt)
    expect(touchCall!.index).toBeLessThan(inside.indexOf('mb = res.get("match", {})'))
    // at the chunk loop's indent: one touch per iteration, not one per run
    const loopIndent = /\n(\s+)for i in range\(0, n, args\.chunk\):/.exec(inside)![1]
    expect(touchCall![1].length).toBe(loopIndent.length + 4)
    // the only touch call in the whole runner (the stale-leave sweep never touches; the docstring only mentions it)
    expect(runnerSrc.match(/^\s+import_run\.touch_roster_import_run\(url, key, run_id\)\s*$/gm)).toHaveLength(1)
  })

  it('prints the returns line in the MOVEMENT ROWS block from the SQL counters, read with .get(..., 0)', () => {
    const at = inside.indexOf('=== MOVEMENT ROWS')
    expect(at).toBeGreaterThan(-1)
    const tail = inside.slice(at)
    expect(tail).toContain('key_ret = "returns_filed" if args.apply else "returns_would_file"')
    expect(tail).toContain("movements.get(key_ret, 0)")
    expect(tail).toContain("movements.get('returns_skipped_no_detachment', 0)")
    expect(tail).toContain("print(f\"  returns {'filed' if args.apply else 'would file'} {movements.get(key_ret, 0)} \"")
    expect(tail).toContain('f"(no detachment {movements.get(\'returns_skipped_no_detachment\', 0)})")')
    // summed across chunks with the other integer counters
    expect(inside).toMatch(/for k, v in \(res\.get\("movements"\) or \{\}\)\.items\(\):\n\s+if isinstance\(v, int\):\n\s+movements\[k\] \+= v/)
  })

  it('imports a helper that defines the touch call for the database function the migration creates', () => {
    const helper = readFileSync(join(SCRIPTS, 'reseed_import_run.py'), 'utf8')
    expect(helper).toContain('TOUCH_RPC = "touch_roster_import_run"')
    expect(helper).toMatch(/def touch_roster_import_run\(url: str, key: str, run_id: Optional\[int\],/)
    expect(helper).toContain('{"p_run_id": run_id}')
  })
})

// Deployment Statistics PR 3 (D7d): since PR 3 the roster import files its own "returned to duty" assignment order as the
// non-login system actor (the stale-leave sweep already did for a closed leave). The parser's "AO filed after the export"
// detachment guard must not read those as an app reassignment, or the guard the import just returned would keep a stale
// detachment against the office's next real move in Glide. Only a person's AO protects a placement.
describe('roster reseed — the detachment guard ignores system-filed assignment orders (D7d)', () => {
  const ACTOR = /SYSTEM_ACTOR_ID = '([0-9a-f-]{36})'/.exec(readFileSync(join(__dirname, '..', '..', 'lib', 'system-actor.ts'), 'utf8'))![1]
  const RETURN_TYPES = [
    ...(/SYSTEM_FILED_RETURN_TYPES = \[([^\]]*)\]/.exec(
      readFileSync(join(__dirname, '..', '..', 'lib', 'movements', 'system-filed.ts'), 'utf8'),
    )![1].matchAll(/'([a-z_]+)'/g)),
  ].map((m) => m[1])

  const fnAt = parserSrc.indexOf('\ndef suppress_app_reassigned_detachments(')
  const fnSrc = parserSrc.slice(fnAt, parserSrc.indexOf('\ndef drop_codeless_shadow_rows('))

  it('names the same system actor and return types as the app (lib/system-actor.ts, lib/movements/system-filed.ts)', () => {
    expect(ACTOR).toMatch(/^00000000-0000-0000-0000-0000000005a5$/)
    expect(RETURN_TYPES).toEqual(['assignment_order', 'on_duty_borrowed'])
    expect(parserSrc).toContain(`SYSTEM_ACTOR_ID = "${ACTOR}"`)
    expect(parserSrc).toContain(`SYSTEM_FILED_AO_TYPES = (${RETURN_TYPES.map((t) => `"${t}"`).join(', ')})`)
  })

  it('reads submitted_by and movement_type, and skips a system-filed AO before it can become the guard\'s ao_target', () => {
    expect(fnAt, 'suppress_app_reassigned_detachments moved').toBeGreaterThan(-1)
    expect(fnSrc).toMatch(/guard_movement_reports\?select=[^)]*submitted_by/)
    const skip = fnSrc.indexOf('if is_system_filed_ao(m):')
    expect(skip, `${parser.file} lost the system-filed AO skip`).toBeGreaterThan(-1)
    expect(skip).toBeLessThan(fnSrc.indexOf('ao_target[gid] = m["detachment_id"]'))
  })

  // Runs the REAL function from the newest parser against a fake PostgREST (nothing is read from a database or a sheet; openpyxl,
  // the parser's one third-party import, is stubbed so this needs only the standard library). Each scenario is one guard whose
  // sheet names a new detachment while the database holds the current one; prints which guard codes were suppressed.
  const DRIVER = [
    'import contextlib, importlib.util, io, json, sys, types',
    'from pathlib import Path',
    'sys.modules["openpyxl"] = types.SimpleNamespace(load_workbook=None)',
    'spec = importlib.util.spec_from_file_location("parser_under_test", sys.argv[1])',
    'p = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(p)',
    'p.XLSX_PATH = Path("2026-11-01-guards-profiling-recomputed.xlsx")',
    'ACTOR, OTHER = sys.argv[2], "11111111-1111-1111-1111-111111111111"',
    'def ao(gid, det, by, created, mtype="assignment_order"):',
    '    return {"guard_id": gid, "detachment_id": det, "effective_date": created[:10], "created_at": created,',
    '            "review_status": "acknowledged", "movement_type": mtype, "submitted_by": by}',
    'SCENARIOS = {',
    '    "system_only": [ao("e", "cur", ACTOR, "2026-11-03T01:00:00Z")],',
    '    "system_borrowed_only": [ao("e", "cur", ACTOR, "2026-11-03T01:00:00Z", "on_duty_borrowed")],',
    '    "person": [ao("e", "cur", OTHER, "2026-11-03T01:00:00Z")],',
    '    "no_submitter": [ao("e", "cur", None, "2026-11-03T01:00:00Z")],',
    '    "newer_system_older_person": [ao("e", "cur", ACTOR, "2026-11-04T01:00:00Z"), ao("e", "cur", OTHER, "2026-11-03T01:00:00Z")],',
    '    "newer_person_older_system": [ao("e", "cur", OTHER, "2026-11-04T01:00:00Z"), ao("e", "cur", ACTOR, "2026-11-03T01:00:00Z")],',
    '    "person_elsewhere_then_system": [ao("e", "elsewhere", OTHER, "2026-11-03T01:00:00Z"), ao("e", "cur", ACTOR, "2026-11-04T01:00:00Z")],',
    '}',
    'out, seen = {}, []',
    'for name, movements in SCENARIOS.items():',
    '    # newest first, as the real query orders them',
    '    movements = sorted(movements, key=lambda m: m["created_at"], reverse=True)',
    '    def http_get(url, key, path, _m=movements):',
    '        seen.append(path)',
    '        if path.startswith("employees?"):',
    '            return [{"id": "e", "guard_code": "G1", "full_name": "Synthetic Guard", "detachment_id": "cur"}]',
    '        assert path.startswith("guard_movement_reports?"), path',
    '        return list(_m)',
    '    p.http_get = http_get',
    '    rows = [{"guard_code": "G1", "name": "Synthetic Guard", "detachment_id": "sheet-new"}]',
    '    with contextlib.redirect_stdout(io.StringIO()):',
    '        suppressed = p.suppress_app_reassigned_detachments(rows, "u", "k")',
    '    out[name] = {"suppressed": [s["guard_code"] for s in suppressed], "row_detachment": rows[0]["detachment_id"]}',
    'out["_paths"] = sorted(set(seen))',
    'print(json.dumps(out))',
  ].join('\n')
  // Same interpreter note as reseed-round.test.ts: a PATH `python3` can be a dead 2017 3.5.
  const PYTHON = existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3'
  const run = (): Record<string, { suppressed: string[]; row_detachment: string | null }> & { _paths: string[] } =>
    JSON.parse(execFileSync(PYTHON, ['-c', DRIVER, join(SCRIPTS, parser.file), ACTOR], { encoding: 'utf8' }))
  const out = run()

  it('keeps the sheet\'s detachment when the only newer AO is system-filed (the import\'s own return, or a leave sweep)', () => {
    expect(out.system_only.suppressed).toEqual([])
    expect(out.system_only.row_detachment).toBe('sheet-new')
    expect(out.system_borrowed_only.suppressed).toEqual([])
  })

  it('still protects a placement a person set with an AO after the export', () => {
    expect(out.person.suppressed).toEqual(['G1'])
    expect(out.person.row_detachment).toBeNull()
    // a row with no submitter is not system-filed
    expect(out.no_submitter.suppressed).toEqual(['G1'])
  })

  it('lets a person\'s AO count even when a newer system-filed AO sits on top of it', () => {
    expect(out.newer_system_older_person.suppressed).toEqual(['G1'])
    expect(out.newer_person_older_system.suppressed).toEqual(['G1'])
  })

  it('does not let a system-filed AO stand in for a person\'s AO that points elsewhere', () => {
    // the person's AO named another detachment, so the guard was not placed by an AO: the sheet's move wins
    expect(out.person_elsewhere_then_system.suppressed).toEqual([])
  })

  it('asked the database for submitted_by and movement_type', () => {
    const movementPath = out._paths.find((p) => p.startsWith('guard_movement_reports?'))!
    expect(movementPath).toContain('submitted_by')
    expect(movementPath).toContain('movement_type')
  })
})

// Round 22 lost 12 single-guard status transitions because the runner printed only the top 25,
// and the ship report copies its table from that print. Pin the full list on the newest runner.
// Returns the line that prints the transition table, or null when the runner has none. The loop
// header must sit on ONE line ending in `:` (an optional comment after it), so a loop wrapped onto
// a continuation line, where a slice could hide, is not found and the test fails closed.
function transitionPrintLoop(src: string): string | null {
  const m = /^\s*for \(frm, to\), nn in sorted\(trans\.items\(\)[^\n]*:[ \t]*(?:#[^\n]*)?$/m.exec(src)
  return m ? m[0] : null
}

// True when that loop cuts the list: any subscript holding a colon (`[:25]`, `[0:25]`, `[-25:]`,
// `[:TOP_N + 1]`), wherever it sits on the line (a trailing comment does not hide it). The full
// loop's subscripts (`kv[1]`, `kv[0][0]`) hold no colon. Any other loop shape (islice, a helper)
// is not found by transitionPrintLoop, so the test fails closed on it.
function cutsTransitions(loop: string): boolean {
  return /\[[^\]]*:[^\]]*\]/.test(loop)
}

// The RPC's per-call cap on status_transitions (`LIMIT n` after `INTO v_status_tr`) in the NEWEST
// migration that defines it, or null.
function rpcTransitionCap(): number | null {
  const dir = join(SCRIPTS, '..', 'supabase', 'migrations')
  const files = readdirSync(dir).filter((f) => /^\d{14}_.*\.sql$/.test(f)).sort()
  for (const f of files.reverse()) {
    const src = readFileSync(join(dir, f), 'utf8')
    const at = src.lastIndexOf('INTO v_status_tr')
    if (at < 0) continue
    // Bounded to that statement (up to its `;`), so a later query's LIMIT is never read as this cap.
    const end = src.indexOf(';', at)
    const m = /LIMIT\s+(\d+)/.exec(src.slice(at, end < 0 ? undefined : end))
    return m ? Number(m[1]) : null
  }
  return null
}

// The newest migration file that defines the status_transitions statement (`INTO v_status_tr`), or null.
function newestStatusTransitionsMigration(): string | null {
  const dir = join(SCRIPTS, '..', 'supabase', 'migrations')
  const files = readdirSync(dir).filter((f) => /^\d{14}_.*\.sql$/.test(f)).sort()
  for (const f of files.reverse()) {
    if (readFileSync(join(dir, f), 'utf8').includes('INTO v_status_tr')) return f
  }
  return null
}

describe('roster reseed — the newest runner prints every status transition', () => {
  it(`${runner.file} prints the whole transition table, not a top-N cut`, () => {
    const loop = transitionPrintLoop(runnerSrc)
    expect(loop, `${runner.file} no longer prints a status-transition table — update this test`).not.toBeNull()
    expect(cutsTransitions(loop!), `${runner.file} cuts the transition list: ${loop!.trim()}`).toBe(false)
    expect(runnerSrc).toContain('=== STATUS TRANSITIONS (old -> new, all) ===')
  })

  // The RPC's per-call cap used to be `LIMIT 40`; migration 20261126100000 removed it. The runner follows the NEWEST migration
  // that defines the statement: a capped function needs the runner's cap constant and per-chunk detection (so a cut list is named),
  // an uncapped one needs neither, but BOTH keep the reconcile (listed vs changes['status']) and the incomplete-table warning.
  const reconcileAndWarning = () => {
    expect(runnerSrc).toMatch(/listed, status_total = sum\(trans\.values\(\)\), changes\.get\("status", 0\)/)
    // incomplete = the count mismatch only (a chunk AT a cap can be complete)
    expect(runnerSrc).toMatch(/\n\s+table_short = listed != status_total\n\s+if table_short:\n(?:[^\n]*\n){0,12}?\s+print\(f"  ⚠ TRANSITION TABLE INCOMPLETE/)
    // the offboard counts come from the same table: lower bounds when it is short
    expect(runnerSrc).toMatch(/at_least = "at least " if table_short else ""/)
    expect(runnerSrc).toMatch(/into offboard status: {2}\{at_least\}\{into_off\}/)
    expect(runnerSrc).toMatch(/out of offboard status: \{at_least\}\{outof_off\}/)
  }

  it(`${runner.file} reconciles the table and warns when it is short (capped RPC: pinned cap; uncapped RPC: no cap constant)`, () => {
    const migration = newestStatusTransitionsMigration()
    expect(migration, 'no INTO v_status_tr statement in any reseed migration — update this test').not.toBeNull()
    const cap = rpcTransitionCap()
    if (cap !== null) {
      expect(runnerSrc, 'TRANSITIONS_RPC_CAP must equal the RPC LIMIT').toMatch(new RegExp(`\\nTRANSITIONS_RPC_CAP = ${cap}\\n`))
      expect(runnerSrc).toMatch(/if len\(chunk_trans\) >= TRANSITIONS_RPC_CAP:\s*\n\s+capped_chunks\.append\(/)
      // after --apply a dry run lists nothing, so the hint must branch on it
      expect(runnerSrc).toMatch(/if args\.apply else "a dry run with a smaller --chunk lists the missing pairs"/)
    } else {
      expect(runnerSrc, `${migration} returns every pair: the runner must not carry a cap`).not.toContain('TRANSITIONS_RPC_CAP')
      expect(runnerSrc).not.toContain('capped_chunks')
      // the hint names the migration that removed the cap (not applied yet, or rolled back, are both causes), and still
      // branches on --apply (a dry run lists nothing afterwards; before it, a smaller --chunk lists the missing pairs)
      expect(runnerSrc).toContain('the RPC returns every pair since migration 20261126100000')
      expect(runnerSrc).toContain('that migration is not applied yet, or was rolled back')
      expect(runnerSrc).toMatch(/if args\.apply else "a dry run with a smaller --chunk lists the missing pairs"/)
    }
    reconcileAndWarning()
  })

  it('the newest status_transitions migration resolves to the uncapped one or a later one (control)', () => {
    const migration = newestStatusTransitionsMigration()
    expect(migration! >= '20261126100000_reseed_transitions_uncapped.sql').toBe(true)
  })

  it('tells a cut loop from a full one (control shapes)', () => {
    const cut = '        for (frm, to), nn in sorted(trans.items(), key=lambda kv: -kv[1])[:25]:'
    const full = '        for (frm, to), nn in sorted(trans.items(), key=lambda kv: (-kv[1], str(kv[0][0]))):'
    const sliced = '        for (frm, to), nn in itertools.islice(sorted(trans.items()), 10):'
    const head = '        for (frm, to), nn in sorted(trans.items(), key=lambda kv: -kv[1])'
    for (const tail of ['[:25]:  # top 25', '[0:25]:', '[-25:]:', '[:TOP_N + 1]:']) {
      expect(cutsTransitions(head + tail), tail).toBe(true)
    }
    expect(transitionPrintLoop(`x = 1\n${cut}\n`)).toBe(cut)
    expect(cutsTransitions(cut)).toBe(true)
    expect(cutsTransitions(full)).toBe(false)
    expect(transitionPrintLoop(`x = 1\n${sliced}\n`), "an islice loop fails closed").toBeNull()
    expect(transitionPrintLoop('x = 1\n')).toBeNull()
    const wrapped = '        for (frm, to), nn in sorted(trans.items(),\n                                    key=lambda kv: -kv[1])[:25]:'
    expect(transitionPrintLoop(`x = 1\n${wrapped}\n`), 'a wrapped loop fails closed').toBeNull()
    const commented = head + ':  # every pair'
    expect(transitionPrintLoop(`x = 1\n${commented}\n`), 'a trailing comment is still found').toBe(commented)
  })
})

// Review round 2 of the accessibility old-site diff (PR #2501): the import never matches a DMC placeholder by name (the RPC's name step skips it), so the
// parser's name indexes must not list one either, and a no-value first segment of a phone cell is no phone. Runs the REAL functions of the newest parser
// against a fake PostgREST (openpyxl stubbed, standard library only).
describe('roster reseed — placeholders and no-value phone segments (review round 2)', () => {
  const PYTHON = existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3'
  const DRIVER = [
    'import importlib.util, json, sys, types',
    'sys.modules["openpyxl"] = types.SimpleNamespace(load_workbook=None)',
    'spec = importlib.util.spec_from_file_location("parser_under_test", sys.argv[1])',
    'p = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(p)',
    'EMPS = [',
    '    {"id": "e1", "guard_code": "G1", "full_name": "Real, Guard", "detachment_id": None, "status": "reserve", "created_at": "2026-01-01", "is_placeholder": False},',
    '    {"id": "e2", "guard_code": None, "full_name": "Open, Placeholder", "detachment_id": None, "status": "on_duty", "created_at": "2026-01-02", "is_placeholder": True},',
    '    {"id": "e3", "guard_code": "G3", "full_name": "Coded, Placeholder", "detachment_id": None, "status": "on_duty", "created_at": "2026-01-03", "is_placeholder": True},',
    ']',
    'def http_get(url, key, path):',
    '    return list(EMPS) if "offset=0" in path else []',
    'p.http_get = http_get',
    'name_by_code, all_names = p.fetch_name_by_code("u", "k")',
    'by_code, by_name = p.fetch_employee_index("u", "k", rpc_order=True)',
    'cells = [("N/A, 09000000001", None), ("n/a", "09000000001"), ("09000000001, N/A", None), (None, "N/A, 09000000002"), ("Unknown,09000000001", None), ("09000000001, 09000000002", None), ("N/A\\t, 09000000001", None), ("N/A\\u00a0, 09000000001", None), ("N/A\\u2003, 09000000001", None)]',
    'print(json.dumps({"all_names": sorted(all_names), "by_name": sorted(by_name), "by_code": sorted(by_code), "name_by_code": name_by_code,',
    '                  "contacts": [p.parse_contact(a, b) for a, b in cells]}))',
  ].join('\n')
  const out = JSON.parse(execFileSync(PYTHON, ['-c', DRIVER, join(SCRIPTS, parser.file)], { encoding: 'utf8' })) as {
    all_names: string[]; by_name: string[]; by_code: string[]; name_by_code: Record<string, string>; contacts: Array<string | null>
  }

  it('the name set of the chunk simulation and the employee index leave out a placeholder (the RPC never name-matches one), and keep a coded employee', () => {
    // failure caught: a codeless row named like a placeholder is predicted to match it, so the simulation and the unconfirmed-alias listing diverge from what the RPC does
    // the placeholder that holds a guard code (flag still true) is a real guard and stays in
    expect(out.all_names).toEqual(['Coded, Placeholder', 'Real, Guard'])
    expect(out.by_name).toEqual(['coded, placeholder', 'real, guard'])
    expect(out.by_code).toEqual(['G1', 'G3'])
    expect(out.name_by_code).toEqual({ G1: 'Real, Guard', G3: 'Coded, Placeholder' })
  })

  it('refuses a sheet where ANY coded row has no Guard Name, and reads one where every coded row is named (synthetic sheets)', () => {
    // failure caught: a coded row whose Guard Name reads blank (formulas never recalculated, or a blank in Glide) gives the wrong-person guard nothing to compare, so an apply writes another guard's fields onto a mistyped code
    const DRV = [
      'import importlib.util, json, sys, types',
      'sys.modules["openpyxl"] = types.SimpleNamespace(load_workbook=None)',
      'spec = importlib.util.spec_from_file_location("parser_under_test", sys.argv[1])',
      'p = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(p)',
      'def sheet(names):',
      '    header = tuple(p.REQUIRED_HEADERS)',
      '    rows = []',
      '    for i, nm in enumerate(names):',
      '        r = [None] * len(header)',
      '        r[header.index("Guard Name")] = nm',
      '        r[header.index("Guard Code")] = None if nm == "" else "G%d" % (i + 1)',
      '        if nm == "": r[header.index("Guard Name")] = None',
      '        rows.append(tuple(r))',
      '    s = types.SimpleNamespace(iter_rows=lambda min_row=1, values_only=True: iter([header] + rows))',
      '    return types.SimpleNamespace(active=s)',
      'p.require_sheet = lambda x: x',
      'p.resolve_exit_block = lambda h, rows: types.SimpleNamespace(evidence="stub", get=lambda r, f: None)',
      'res = types.SimpleNamespace(resolve=lambda raw: None, last_alias_key=None)',
      'out = {}',
      'for label, names in (("blank", [None, None]), ("partial", ["Doe, Jane", None]), ("commaonly", ["Doe, Jane", ", "]), ("named", ["Doe, Jane", "Roe, Rick", ""])):',
      '    p.load_workbook = lambda *a, _n=names, **k: sheet(_n)',
      '    try:',
      '        out[label] = {"rows": len(p.load_rows(res))}',
      '    except SystemExit as e:',
      '        out[label] = {"refused": str(e)}',
      'print(json.dumps(out))',
    ].join('\n')
    const res = JSON.parse(execFileSync(PYTHON, ['-c', DRV, join(SCRIPTS, parser.file)], { encoding: 'utf8' }).trim().split('\n').pop() as string) as {
      blank: { refused?: string }; partial: { refused?: string }; commaonly: { refused?: string }; named: { rows?: number }
    }
    expect(res.blank.refused).toMatch(/2 coded row.*Guard Name.*recalculate/i)
    expect(res.partial.refused).toMatch(/1 coded row.*Guard Name.*recalculate/i)
    // a name with no tokens (", ") reads as blank to the wrong-person guard too
    expect(res.commaonly.refused).toMatch(/1 coded row.*Guard Name.*recalculate/i)
    // a codeless row with a blank name ("" above) is not this check's business
    expect(res.named.rows).toBe(3)
  })

  it('a phone cell whose FIRST segment is a no-value spelling sends nothing (SQL reads it as unreadable and must not see a literal "N/A")', () => {
    // failure caught: "N/A, 0900..." sent contact_number "N/A", which the employee UPDATE wrote over the guard's real number
    // a tab, no-break space or em space before the comma is trimmed like the SQL normaliser does: no value on both sides (R3-B3, R4-B1)
    expect(out.contacts).toEqual([null, '09000000001', '09000000001', null, null, '09000000001', null, null, null])
  })
})
