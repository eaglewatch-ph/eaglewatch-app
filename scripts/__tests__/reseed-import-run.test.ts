// scripts/reseed_import_run.py records the roster-import run around a reseed apply (Deployment
// Statistics, Rev 3 F2). Its behaviour is checked by its own --self-test, which fakes the HTTP
// layer (no network): apply opens and closes once; a dry run never calls either; a missing
// function (404 / PGRST202) warns and carries on; any other begin error aborts before a chunk;
// finish runs even when a chunk raises and never hides it, and (R1-B1) the run is closed as FAILED when the block raised and as
// successful when it finished. A failed finish is retried 3 times (1 s, 3 s, 9 s) before NOT CLOSED is printed, and the new
// touch_roster_import_run (stamps the run's last activity after each committed chunk) is retried the same way and is NEVER fatal
// (PR 3 D5 / R3). This keeps that self-test running in CI.
//
// Stats-correctness D3 / D5: tracked_import_run(..., export_day=) records the sheet's export day with
// set_roster_import_export_day right after begin (a real error is fatal before any chunk, a missing function warns once), and after a
// successful close refreshes the statistics with exactly 120 per-day compute_deployment_stats calls (never fatal).
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { realWallClockNow } from '@/vitest.clock-offset'

const HELPER = join(__dirname, '..', 'reseed_import_run.py')
// Same interpreter note as reseed-round.test.ts: a PATH `python3` can be a dead 2017 3.5.
const PYTHON = existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3'

describe('reseed_import_run.py — the import-run wrapper', () => {
  it('passes its own self-test', () => {
    const out = execFileSync(PYTHON, [HELPER, '--self-test'], { encoding: 'utf8' })
    expect(out).toContain('self-test OK')
  })

  // Drives tracked_import_run with a fake RPC layer and prints the calls it made as JSON (no network).
  const DRIVER = [
    'import json, sys',
    'sys.path.insert(0, sys.argv[1])',
    'import reseed_import_run as m',
    'calls = []',
    'def post(url, key, name, body):',
    '    calls.append([name, body])',
    '    return 41 if name == m.BEGIN_RPC else None',
    'try:',
    '    with m.tracked_import_run("u", "k", True, post, lambda s: None):',
    '        if sys.argv[2] == "raise":',
    '            raise RuntimeError("chunk 3 failed")',
    'except RuntimeError:',
    '    pass',
    'print(json.dumps(calls))',
  ].join('\n')
  const finishCalls = (mode: 'raise' | 'finish'): unknown[] =>
    (JSON.parse(execFileSync(PYTHON, ['-I', '-c', DRIVER, join(__dirname, '..'), mode], { encoding: 'utf8' })) as [string, unknown][])
      .filter(([name]) => name === 'finish_roster_import_run')
      .map(([, body]) => body)

  it('closes the run as failed (p_ok false) when a chunk raised', () => {
    expect(finishCalls('raise')).toEqual([{ p_run_id: 41, p_ok: false }])
  })

  it('closes the run as successful (p_ok true) when the block finished', () => {
    expect(finishCalls('finish')).toEqual([{ p_run_id: 41, p_ok: true }])
  })

  // Drives finish / touch against an RPC layer that never answers, with a recording sleep (nothing really waits), and
  // prints what happened as JSON: the calls made, the pauses asked for, what was printed and whether anything escaped.
  const DOWN_DRIVER = [
    'import json, sys',
    'sys.path.insert(0, sys.argv[1])',
    'import reseed_import_run as m',
    'calls, naps, lines = [], [], []',
    'def post(url, key, name, body):',
    '    calls.append([name, body])',
    '    raise m.RpcHttpError(503, "unavailable")',
    'escaped = False',
    'try:',
    '    if sys.argv[2] == "touch":',
    '        result = m.touch_roster_import_run("u", "k", 41, post, lines.append, sleep=naps.append)',
    '    else:',
    '        result = m.finish_roster_import_run("u", "k", 41, post, lines.append, sleep=naps.append)',
    'except BaseException:',
    '    escaped = True',
    '    result = None',
    'print(json.dumps({"calls": calls, "naps": naps, "lines": lines, "escaped": escaped, "result": result}))',
  ].join('\n')
  const whenDown = (fn: 'touch' | 'finish'): { calls: [string, unknown][]; naps: number[]; lines: string[]; escaped: boolean; result: boolean | null } =>
    JSON.parse(execFileSync(PYTHON, ['-I', '-c', DOWN_DRIVER, join(__dirname, '..'), fn], { encoding: 'utf8' }))

  it('retries a finish that keeps failing 3 times (1 s, 3 s, 9 s), then prints NOT CLOSED with the hand fix and does not raise', () => {
    const out = whenDown('finish')
    expect(out.calls).toEqual(Array(4).fill(['finish_roster_import_run', { p_run_id: 41, p_ok: true }]))
    expect(out.naps).toEqual([1, 3, 9])
    expect(out.escaped).toBe(false)
    expect(out.result).toBe(false)
    const text = out.lines.join('\n')
    expect(text).toContain('IMPORT RUN #41 NOT CLOSED')
    expect(text).toContain('select public.finish_roster_import_run(41);')
    // the hand fix still works after the next import closed the run as stale (D5)
    expect(text).toContain('still works after that')
    expect(text).toMatch(/stale/)
  })

  it('retries a touch that keeps failing 3 times (1 s, 3 s, 9 s), then gives up with ONE warning line and does not raise', () => {
    const out = whenDown('touch')
    expect(out.calls).toEqual(Array(4).fill(['touch_roster_import_run', { p_run_id: 41 }]))
    expect(out.naps).toEqual([1, 3, 9])
    expect(out.escaped).toBe(false)
    expect(out.result).toBe(false)
    expect(out.lines).toHaveLength(1)
    expect(out.lines[0]).toMatch(/^WARNING: .*#41/)
  })

  // Drives the real wrapper with a fake RPC layer. mode: 'ok' | 'setter404' | 'setter22023' | 'dayfail'. Prints the calls and lines as JSON.
  const EXPORT_DRIVER = [
    'import json, sys',
    'sys.path.insert(0, sys.argv[1])',
    'import reseed_import_run as m',
    'mode = sys.argv[2]',
    'calls, lines, ran = [], [], []',
    'def post(url, key, name, body):',
    '    calls.append([name, body])',
    '    if name == m.BEGIN_RPC:',
    '        return 41',
    '    if name == m.EXPORT_DAY_RPC and mode == "setter404":',
    '        raise m.RpcHttpError(404, "")',
    '    if name == m.EXPORT_DAY_RPC and mode == "setter22023":',
    '        raise m.RpcHttpError(400, \'{"code":"22023"}\')',
    '    if name == m.STATS_RPC and mode == "alldown":',
    '        raise m.RpcHttpError(503, "down")',
    '    if name == m.STATS_RPC and mode == "dayfail" and body["p_date"] == "2026-09-01":',
    '        raise m.RpcHttpError(500, "timeout")',
    '    return None',
    // dayfail fails one fixed day, so the import day is pinned: with the real clock 2026-09-01 leaves the 120-day window
    // (yesterday - 119 … yesterday) on 2026-12-31 PHT and the test would fail from then on (#2990).
    'if mode == "dayfail":',
    '    import datetime',
    '    m.today_pht = lambda: datetime.date(2026, 11, 10)',
    'fatal = False',
    'try:',
    '    with m.tracked_import_run("u", "k", True, post, lines.append, sleep=lambda s: None, export_day="2026-11-05"):',
    '        ran.append("chunk")',
    'except m.ImportRunError:',
    '    fatal = True',
    'print(json.dumps({"calls": calls, "lines": lines, "ran": ran, "fatal": fatal}))',
  ].join('\n')
  type Driven = { calls: [string, Record<string, unknown>][]; lines: string[]; ran: string[]; fatal: boolean }
  const driven = (mode: string): Driven =>
    JSON.parse(execFileSync(PYTHON, ['-I', '-c', EXPORT_DRIVER, join(__dirname, '..'), mode], { encoding: 'utf8' }))
  const names = (d: Driven): string[] => d.calls.map(([n]) => n)

  it('records the export day once, right after begin and before the first chunk', () => {
    const d = driven('ok')
    expect(d.calls.slice(0, 3)).toEqual([
      ['begin_roster_import_run', {}],
      ['set_roster_import_export_day', { p_run_id: 41, p_export_day: '2026-11-05' }],
      ['finish_roster_import_run', { p_run_id: 41, p_ok: true }],
    ])
    expect(names(d).filter((n) => n === 'set_roster_import_export_day')).toHaveLength(1)
    expect(d.ran).toEqual(['chunk'])
  })

  it('a missing setter (404) warns once and the run carries on', () => {
    const d = driven('setter404')
    expect(d.fatal).toBe(false)
    expect(d.ran).toEqual(['chunk'])
    expect(d.lines.filter((l) => l.startsWith('WARNING'))).toEqual([
      'WARNING: export day NOT recorded — the window ends on the run day (export day 2026-11-05)',
    ])
  })

  it('a real setter error (22023) is fatal before any chunk and closes the opened run as failed', () => {
    const d = driven('setter22023')
    expect(d.fatal).toBe(true)
    expect(d.ran).toEqual([])
    expect(names(d)).toEqual(['begin_roster_import_run', 'set_roster_import_export_day', 'finish_roster_import_run'])
    expect(d.calls[2][1]).toEqual({ p_run_id: 41, p_ok: false })
  })

  it('refreshes exactly 120 days after the close, one compute_deployment_stats call per day, yesterday - 119 … yesterday', () => {
    // The Python child reads the real clock, so sample the real wall clock around it, not the time-bomb tripwire's shifted
    // Date.now() (#2990; see vitest.clock-offset.ts). Before + after covers a PHT midnight crossing during the run.
    const before = realWallClockNow()
    const d = driven('ok')
    const after = realWallClockNow()
    const stats = d.calls.filter(([n]) => n === 'compute_deployment_stats').map(([, b]) => b.p_date as string)
    expect(stats).toHaveLength(120)
    expect(new Set(stats).size).toBe(120)
    expect(names(d).indexOf('compute_deployment_stats')).toBeGreaterThan(names(d).indexOf('finish_roster_import_run'))
    // consecutive days, oldest first, ending yesterday (PHT) of the import day
    const ms = stats.map((x) => Date.parse(x + 'T00:00:00Z'))
    ms.slice(1).forEach((m, i) => expect(m - ms[i]).toBe(86400000))
    const phtYesterday = (ms: number): string => {
      const pht = new Date(ms + 8 * 3600 * 1000)
      return new Date(Date.UTC(pht.getUTCFullYear(), pht.getUTCMonth(), pht.getUTCDate() - 1)).toISOString().slice(0, 10)
    }
    expect([phtYesterday(before), phtYesterday(after)]).toContain(stats[119])
    expect(d.lines.some((l) => /^stats refreshed 120 days \(\d{4}-\d{2}-\d{2} … \d{4}-\d{2}-\d{2}\)$/.test(l))).toBe(true)
  })

  it('one failed day: retried once, the other days still run, the INCOMPLETE line names it, nothing is fatal', () => {
    const d = driven('dayfail')
    const stats = d.calls.filter(([n]) => n === 'compute_deployment_stats').map(([, b]) => b.p_date)
    expect(d.fatal).toBe(false)
    expect(stats.filter((x) => x === '2026-09-01').length).toBeLessThanOrEqual(2)
    expect(d.lines.join('\n')).toMatch(/STATS REFRESH INCOMPLETE: [01] of 120 days failed/)
  })

  it('circuit breaker: after 3 consecutive failed days (each retried once) the refresh stops calling and names the skipped range', () => {
    const d = driven('alldown')
    const stats = d.calls.filter(([n]) => n === 'compute_deployment_stats')
    expect(d.fatal).toBe(false)
    expect(stats).toHaveLength(6)
    const text = d.lines.join('\n')
    expect(text).toMatch(/STATS REFRESH INCOMPLETE: 120 of 120 days failed \(.*\d{4}-\d{2}-\d{2} … \d{4}-\d{2}-\d{2} not tried\)/)
    expect(text).toContain('stopped after 3 consecutive failures')
    expect(text.length).toBeLessThan(600)
  })

  it('the runner does not pass refresh_stats= to tracked_import_run', () => {
    const scripts = join(__dirname, '..')
    expect(readFileSync(join(scripts, 'reseed_run_chunked.py'), 'utf8')).not.toMatch(/tracked_import_run\([^#\n]*refresh_stats\s*=/)
  })

  it('the runner passes export_day= and reseed_round --dry-run names the export day it would record', () => {
    const scripts = join(__dirname, '..')
    // synthetic sheet named for today in Manila: the round's day is read from the sheet name and a live round only takes a sheet from the last 14 days.
    // Real clock, not the shifted Date.now(): the Python child reads the real one and refuses a future export day (see vitest.clock-offset.ts).
    const day = new Date(realWallClockNow() + 8 * 3600 * 1000).toISOString().slice(0, 10)
    const dir = mkdtempSync(join(tmpdir(), 'reseed-dry-'))
    const sheet = join(dir, `${day}-guards-profiling-recomputed.xlsx`)
    writeFileSync(sheet, '')  // synthetic: the dry run never opens it
    const out = execFileSync(
      PYTHON,
      ['-I', join(scripts, 'reseed_round.py'), '--sheet', sheet, '--backup', `employees_backup_${day.replace(/-/g, '')}`, '--dry-run'],
      { encoding: 'utf8' },
    )
    expect(out).toContain(`export day   ${day}`)
    expect(out).toContain('nothing is applied')
  })
})
