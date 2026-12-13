// scripts/reseed_round.py is the owner's one command for a reseed round's
// production writes (apply → confirming dry run → name backfill). Its pure
// logic — which runner is newest, the pre-flight refusals, and the reading of
// the confirming dry run — is checked by its own --self-test; these tests keep
// that self-test running in CI and pin the wiring the self-test cannot see.
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const SCRIPTS = join(__dirname, '..')
const WRAPPER = join(SCRIPTS, 'reseed_round.py')
const src = readFileSync(WRAPPER, 'utf8')
// The system interpreter the reseed scripts document; a PATH `python3` can be a stale
// framework install (on the owner's Mac it is a 2017 3.5 that dies with SIGKILL).
const PYTHON = existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3'

describe('reseed_round.py — the owner-run round command', () => {
  it('passes its own self-test', () => {
    const out = execFileSync(PYTHON, [WRAPPER, '--self-test'], { encoding: 'utf8' })
    expect(out).toContain('self-test OK')
  })

  it('applies only through the dated chunked runner', () => {
    expect(src).toMatch(/apply_cmd = runner_cmd \+ \["--apply"\]/)
    expect(src).toMatch(/run\("1\/3 APPLY \(live\)", apply_cmd,/)
    expect(src).toMatch(/runner_cmd = \[sys\.executable, "-u", str\(SCRIPTS \/ rname\)/)
    expect(src).toMatch(/run_round\(run_logged, runner_cmd,/)
    expect(src).not.toContain('reseed_employees_from_xls_')
  })

  it('refuses a newest runner that does not record the import run, before anything is applied', () => {
    const main = src.slice(src.indexOf('\ndef main('))
    const check = main.indexOf('runner_tracking_errors(')
    expect(check, 'main() no longer checks the runner records the import run').toBeGreaterThan(-1)
    expect(check).toBeGreaterThan(main.indexOf('preflight_errors('))
    expect(check).toBeLessThan(main.indexOf('print(f"REFUSED: {e}"'))
    expect(check).toBeLessThan(main.indexOf('run_round('))
  })

  it('checks every log destination before anything is applied', () => {
    const main = src.slice(src.indexOf('\ndef main('))
    expect(main.indexOf('report_path(args.report_dir, sheet')).toBeGreaterThan(-1)
    expect(main.indexOf('report_path(args.report_dir, sheet')).toBeLessThan(main.indexOf('run_round('))
  })

  it('names a name-backfill script that exists', () => {
    const m = /BACKFILL = SCRIPTS \/ "([^"]+)"/.exec(src)
    expect(m, 'BACKFILL constant not found').not.toBeNull()
    expect(existsSync(join(SCRIPTS, m![1]))).toBe(true)
  })

  // R2-F2: the round summary's hand fix for a run the runner could not close must record the SAME outcome as the runner's own line.
  // Drives the real helper (tracked_import_run, whose finish call always fails here) and feeds its output to run_round as the apply log.
  const SUMMARY_DRIVER = [
    'import json, sys',
    'sys.path.insert(0, sys.argv[1])',
    'from pathlib import Path',
    'import reseed_import_run as ir',
    'import reseed_round as rr',
    'out = []',
    'def post(url, key, name, body):',
    '    if name == ir.BEGIN_RPC:',
    '        return 41',
    '    raise ir.RpcHttpError(500, "gateway")',
    'raised = sys.argv[2] == "raise"',
    'try:',
    '    with ir.tracked_import_run("u", "k", True, post, out.append, sleep=lambda s: None):',  // no real back-off waits (1+3+9 s)
    '        if raised:',
    '            raise RuntimeError("chunk 3 failed")',
    'except RuntimeError:',
    '    pass',
    'apply_text = "\\n".join(out) + "\\n"',
    'logs = {k: Path("/tmp/" + k + ".log") for k in ("apply", "confirm", "backfill")}',
    'def run(label, cmd, log):',
    '    return ((1 if raised else 0), apply_text) if label.startswith("1/3") else (0, "")',
    'print(json.dumps({"runner": apply_text, "summary": rr.run_round(run, ["runner"], ["backfill"], logs)[1]}))',
  ].join('\n')
  const summaryFor = (mode: 'raise' | 'finish'): { runner: string; summary: string[] } =>
    JSON.parse(execFileSync(PYTHON, ['-I', '-c', SUMMARY_DRIVER, join(__dirname, '..'), mode], { encoding: 'utf8' }))

  it('R2-F2: a failed run whose close failed gets the hand fix with ", false" in the summary, as the runner prints it', () => {
    const { runner, summary } = summaryFor('raise')
    expect(runner).toContain('select public.finish_roster_import_run(41, false);')
    const line = summary.find((l) => l.startsWith('import run'))
    expect(line, 'the failed apply left no import-run line in the summary').toBeDefined()
    expect(line).toContain('select public.finish_roster_import_run(41, false);')
  })

  it('R2-F2: a successful run whose close failed keeps the plain hand fix (no "false")', () => {
    const { summary } = summaryFor('finish')
    const line = summary.find((l) => l.startsWith('import run'))
    expect(line).toContain('select public.finish_roster_import_run(41);')
    expect(line).not.toContain('false')
  })
})
