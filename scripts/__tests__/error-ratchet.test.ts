// Unit tests for the shared ratchet machinery (scripts/lib/error-ratchet.mjs) behind lint:raw-error-text and
// lint:raw-db-error: the baseline judge, the directive and opt-out recognisers, and the whole CLI against a scratch
// baseline (including a baseline entry whose file no longer exists, which must be reported, never crash).
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { collectComments, hasDirective, judge, judgeAll, measure, optedOut, parseSource } from '../lib/error-ratchet.mjs'
import { SAFE_REFRESH_RULES } from '../lib/safe-refresh-matchers.mjs'
import { CLIENT_RULES } from '../lib/raw-error-matchers.mjs'
import { EWDS_RULES, driftIn } from '../lib/ewds-drift-matchers.mjs'

describe('judge — the baseline only ever shrinks', () => {
  const base = { 'a.tsx': 2, 'b.tsx': 1 }
  it('equal counts are clean', () => expect(judge({ 'a.tsx': 2, 'b.tsx': 1 }, base)).toEqual([]))
  it('a higher count fails', () => expect(judge({ 'a.tsx': 3, 'b.tsx': 1 }, base).join()).toMatch(/a\.tsx.*baseline allows 2/))
  it('a new file fails', () => expect(judge({ 'a.tsx': 2, 'b.tsx': 1, 'c.tsx': 1 }, base).join()).toMatch(/c\.tsx.*not in the baseline/))
  it('a LOWER count fails as stale', () => expect(judge({ 'a.tsx': 1, 'b.tsx': 1 }, base).join()).toMatch(/a\.tsx.*baseline is stale/))
  it('a baseline entry whose file has no sites any more (fixed, renamed, deleted) fails as a stale entry', () =>
    expect(judge({ 'a.tsx': 2 }, base).join()).toMatch(/stale baseline entry b\.tsx/))
})

describe('judgeAll — staleIsWarning turns a stale baseline into a warning, never growth', () => {
  const base = { 'a.tsx': 2, 'b.tsx': 1 }
  const opts = { staleIsWarning: true }
  it('a LOWER count is a warning, not a problem', () => {
    const r = judgeAll({ 'a.tsx': 1, 'b.tsx': 1 }, base, opts)
    expect(r.problems).toEqual([])
    expect(r.warnings.join()).toMatch(/a\.tsx.*baseline is stale/)
  })
  it('a baseline entry with no sites any more is a warning, not a problem', () => {
    const r = judgeAll({ 'a.tsx': 2 }, base, opts)
    expect(r.problems).toEqual([])
    expect(r.warnings.join()).toMatch(/stale baseline entry b\.tsx/)
  })
  it('a higher count and a file missing from the baseline still fail', () => {
    expect(judgeAll({ 'a.tsx': 3, 'b.tsx': 1 }, base, opts).problems.join()).toMatch(/a\.tsx.*baseline allows 2/)
    expect(judgeAll({ 'a.tsx': 2, 'b.tsx': 1, 'c.tsx': 1 }, base, opts).problems.join()).toMatch(/c\.tsx.*not in the baseline/)
  })
  it('growth next to a stale entry fails and still reports the warning', () => {
    const r = judgeAll({ 'a.tsx': 3 }, base, opts)
    expect(r.problems.join()).toMatch(/a\.tsx.*baseline allows 2/)
    expect(r.warnings.join()).toMatch(/stale baseline entry b\.tsx/)
  })
  it('without the option (the default) a stale baseline is still a problem', () => {
    const r = judgeAll({ 'a.tsx': 1, 'b.tsx': 1 }, base)
    expect(r.warnings).toEqual([])
    expect(r.problems.join()).toMatch(/baseline is stale/)
  })
  it('only the safe-refresh rule set opts in; lint:raw-error-text keeps failing on a stale baseline', () => {
    expect(SAFE_REFRESH_RULES.staleIsWarning).toBe(true)
    expect((CLIENT_RULES as { staleIsWarning?: boolean }).staleIsWarning).toBeUndefined()
  })
})

describe('measure — a listed-but-missing file is skipped, never a crash', () => {
  const rs = { directive: 'use client', scanParsed: () => [{ line: 1, rule: 'R1', code: 'x' }] }
  it('a null read (file deleted since it was listed) counts nothing and does not throw', () => {
    const files = ['gone.tsx', 'here.tsx']
    const out = measure(rs, files, (f: string) => (f === 'here.tsx' ? "'use client'\nconst message = 1" : null))
    expect(out.counts).toEqual({ 'here.tsx': 1 })
    expect(out.scanned).toBe(1)
  })
  // lint:ewds: migrating a file off its last drift hint must not lower `scanned`, or the floor starves and the clean-up run exits "blind".
  it('countListed counts every readable listed file, hinted or not; the default counts only hinted ones', () => {
    const files = ['clean.tsx', 'drift.tsx', 'gone.tsx']
    const read = (f: string) => (f === 'clean.tsx' ? 'const a = 1' : f === 'drift.tsx' ? "const a = 'text-gray-500'" : null)
    const base = { hints: ['-gray-'], needle: '', inScope: () => true, scanParsed: () => [{ line: 1, rule: 'E2', code: 'x' }] }
    expect(measure({ ...base, countListed: true }, files, read).scanned).toBe(2)
    expect(measure(base, files, read).scanned).toBe(1)
    expect(measure({ ...base, countListed: true }, files, read).counts).toEqual({ 'drift.tsx': 1 })
  })
})

describe('hasDirective — the module prologue, parsed', () => {
  const has = (src: string, d: 'use client' | 'use server' = 'use client') => hasDirective(parseSource(src), d)
  it('finds a directive after leading comments, with either quote, after another directive', () => {
    expect(has("// c\n/* x */\n'use client'\nconst a = 1")).toBe(true)
    expect(has('"use client"\nconst a = 1')).toBe(true)
    expect(has("'use strict'\n'use client'\nconst a = 1")).toBe(true)
  })
  it('does not find one mid-file, after an import, in a comment, or the other kind', () => {
    expect(has("const a = 1\n'use client'")).toBe(false)
    expect(has("import x from 'y'\n'use client'")).toBe(false)
    expect(has("// 'use client'\nconst a = 1")).toBe(false)
    expect(has("'use server'\nconst a = 1")).toBe(false)
    expect(has("'use server'\nconst a = 1", 'use server')).toBe(true)
  })
})

// optedOut judges PARSER comments (collectComments), never raw text: `lines` is a source snippet, first/last the node's 0-based lines.
const excused = (lines: string[], first: number, last: number, marker = 'raw-error-ok') =>
  optedOut(collectComments(parseSource(lines.join('\n'), 'x.tsx')), first, last, marker)

describe('optedOut — the reason is mandatory', () => {
  it('counts a reasoned marker on the node line or a comment-only line above', () => {
    expect(excused(['// raw-error-ok: parser message', 'x'], 1, 1)).toBe(true)
    expect(excused(['x // raw-error-ok: why'], 0, 0)).toBe(true)
    expect(excused(['/* raw-error-ok: why */ x'], 0, 0)).toBe(true)
  })
  it('counts a marker on any line a wrapped node spans', () => {
    expect(excused(['setError(', '  a, // raw-error-ok: why', ')'], 0, 2)).toBe(true)
  })
  it("does not count a bare marker, a missing one, a marker two lines up, or the other guard's marker", () => {
    expect(excused(['// raw-error-ok:', 'x'], 1, 1)).toBe(false)
    expect(excused(['/* raw-error-ok: */ x'], 0, 0)).toBe(false)
    expect(excused(['x'], 0, 0)).toBe(false)
    expect(excused(['// raw-error-ok: why', '', 'x'], 2, 2)).toBe(false)
    expect(excused(['// raw-db-error-ok: why', 'x'], 1, 1)).toBe(false)
  })
  it("does not count the PREVIOUS statement's trailing marker, nor a marker inside a string or template literal", () => {
    expect(excused(['a() // raw-error-ok: why', 'x'], 1, 1)).toBe(false)
    expect(excused(["const s = '// raw-error-ok: why'", 'x'], 0, 0)).toBe(false)
    expect(excused(["x = '// raw-error-ok: why'"], 0, 0)).toBe(false)
    expect(excused(['x = `// raw-error-ok: why`'], 0, 0)).toBe(false)
  })
})

// The CLI end to end, against a scratch baseline (`--baseline=<file>`): the real tree is scanned, nothing in the repo is written.
const script = (name: string) => fileURLToPath(new URL(`../${name}`, import.meta.url))
const run = (name: string, ...args: string[]) => spawnSync(process.execPath, [script(name), ...args], { encoding: 'utf8', cwd: process.cwd(), timeout: 120_000 })
// staleWarns: the rule set sets staleIsWarning (only lint:safe-refresh), so a STALE baseline is a printed warning with exit 0; growth fails for all.
// check-raw-error-text.mjs (at zero since #2270) and check-safe-refresh.mjs (at zero since #1948's last slice) are not in this table: the
// site-dependent cases below have nothing to scan; the shared runRatchet machinery stays covered by the remaining row, and the zero state by the
// describe after this one. staleWarns stays as a parameter so a rule set with staleIsWarning can rejoin the table if it ever has sites again.
describe.each([['check-raw-db-error.mjs', false], ['check-ewds-drift.mjs', false]])('%s against a scratch baseline', (name, staleWarns) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-'))
  const baseline = path.join(dir, 'baseline.json')
  it('writes a baseline, then passes against it', { timeout: 60_000 }, () => {
    const w = run(name, '--write-baseline', `--baseline=${baseline}`)
    expect(w.status, w.stderr).toBe(0)
    expect(Object.keys(JSON.parse(fs.readFileSync(baseline, 'utf8'))).length).toBeGreaterThan(0)
    const r = run(name, `--baseline=${baseline}`)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/match the baseline exactly/)
  })
  it('a baseline entry for a file that no longer exists is reported as stale — no crash', { timeout: 60_000 }, () => {
    const b = JSON.parse(fs.readFileSync(baseline, 'utf8'))
    b['components/__ghost__/Deleted.tsx'] = 2
    fs.writeFileSync(baseline, JSON.stringify(b))
    const r = run(name, `--baseline=${baseline}`)
    // lint:safe-refresh warns (exit 0) about a stale entry; the other two keep failing on it.
    expect(r.status).toBe(staleWarns ? 0 : 1)
    expect(r.stderr).toMatch(/stale baseline entry components\/__ghost__\/Deleted\.tsx/)
    expect(r.stderr).not.toMatch(/TypeError|ENOENT|at .*\.mjs:\d+/)
  })
  it('a baseline count ABOVE the tree (a stale, lower-able entry) warns with exit 0 for safe-refresh and fails for the others', { timeout: 60_000 }, () => {
    const b = JSON.parse(fs.readFileSync(baseline, 'utf8'))
    delete b['components/__ghost__/Deleted.tsx']
    const [first] = Object.keys(b)
    b[first] += 1
    fs.writeFileSync(baseline, JSON.stringify(b))
    const r = run(name, `--baseline=${baseline}`)
    expect(r.status).toBe(staleWarns ? 0 : 1)
    expect(r.stderr).toContain(`${first}: `)
    expect(r.stderr).toMatch(/baseline is stale/)
    expect(r.stdout + r.stderr).toMatch(staleWarns ? /within the baseline/ : /problem\(s\)/)
  })
  it('growth (a file missing from the baseline) fails for every rule set, even next to a stale entry', { timeout: 60_000 }, () => {
    const b = JSON.parse(fs.readFileSync(baseline, 'utf8'))
    const [first] = Object.keys(b)
    delete b[first]                            // the tree now has a file the baseline does not know: growth
    b['components/__ghost__/Deleted.tsx'] = 1 // and a stale entry beside it
    fs.writeFileSync(baseline, JSON.stringify(b))
    const r = run(name, `--baseline=${baseline}`)
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/not in the baseline/)
  })
  it('--write-baseline refuses to grow the baseline', { timeout: 60_000 }, () => {
    const b = JSON.parse(fs.readFileSync(baseline, 'utf8'))
    delete b['components/__ghost__/Deleted.tsx']
    const [first] = Object.keys(b)
    b[first] -= 1 // pretend the baseline is lower than the tree: the tree "grew"
    fs.writeFileSync(baseline, JSON.stringify(b))
    const r = run(name, '--write-baseline', `--baseline=${baseline}`)
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/only shrinks/)
  })
})

// lint:raw-error-text (#2270) and lint:safe-refresh (#1948) are at zero: their baselines are `{}`, so these cover the empty-baseline paths of
// the same CLI. staleWarns: lint:safe-refresh only warns (exit 0) on a stale entry; lint:raw-error-text fails on it.
describe.each([
  ['check-raw-error-text.mjs', 'raw-error-text-baseline.json', false],
  ['check-safe-refresh.mjs', 'safe-refresh-baseline.json', true],
])('%s at zero sites', (name, committedBaseline, staleWarns) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-zero-'))
  const baseline = path.join(dir, 'baseline.json')
  it('--write-baseline writes exactly {}, and a run against it matches exactly', { timeout: 60_000 }, () => {
    const w = run(name, '--write-baseline', `--baseline=${baseline}`)
    expect(w.status, w.stderr).toBe(0)
    expect(JSON.parse(fs.readFileSync(baseline, 'utf8'))).toEqual({})
    const r = run(name, `--baseline=${baseline}`)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/0 legacy site\(s\)/)
    expect(r.stdout).toMatch(/match the baseline exactly/)
  })
  it('a baseline entry for a file that no longer exists is reported as stale — no crash', { timeout: 60_000 }, () => {
    fs.writeFileSync(baseline, JSON.stringify({ 'components/__ghost__/Deleted.tsx': 2 }))
    const r = run(name, `--baseline=${baseline}`)
    expect(r.status).toBe(staleWarns ? 0 : 1)
    expect(r.stderr).toMatch(/stale baseline entry components\/__ghost__\/Deleted\.tsx/)
    expect(r.stderr).not.toMatch(/TypeError|ENOENT|at .*\.mjs:\d+/)
  })
  it('the committed baseline is empty, so a legacy site can never be re-admitted by listing it there', () => {
    const committed = fileURLToPath(new URL(`../${committedBaseline}`, import.meta.url))
    expect(JSON.parse(fs.readFileSync(committed, 'utf8'))).toEqual({})
  })
})

// lint:ewds (#2788): a "no growth" ratchet on design drift. Fixtures hold a known count per rule; the CLI cases use a scratch baseline.
describe('lint:ewds matchers and fixtures', () => {
  const fx = (n: string) => fs.readFileSync(path.join(EWDS_RULES.fixtureDir, `${n}.fixture`), 'utf8')
  const byRule = (src: string) => (EWDS_RULES.scan(src) as { rule: string }[]).reduce<Record<string, number>>((m, h) => ({ ...m, [h.rule]: (m[h.rule] ?? 0) + 1 }), {})
  // A blind matcher would make every later "clean" run meaningless.
  it('EWDS_RULES self-test counts match: each rule fires on its planted lines, the negative file is clean', () => {
    expect(byRule(fx('positive'))).toEqual(EWDS_RULES.selfTest.positive)
    expect(EWDS_RULES.scan(fx('negative'))).toEqual([])
  })
  // Drift hidden in a cn() call, a ternary or a template must still be counted, or the guard is trivially dodged.
  it('counts drift written in a cn() call, a ternary arm and a template literal', () => {
    expect(byRule("const a = cn('px-2', ok ? 'text-gray-500' : 'text-[10px]')")).toEqual({ E2: 1, E1: 1 })
    expect(byRule('const a = `bg-zinc-50 ${x}`')).toEqual({ E2: 1 })
    expect(driftIn('hover:text-[0.7rem] [&>td]:text-slate-600').map((h: { rule: string }) => h.rule)).toEqual(['E1', 'E2'])
    // A one-side / axis / ring-offset grey must count, or `border-l-gray-300` alone slips past the guard.
    expect(driftIn('border-l-gray-300 border-t-zinc-500 ring-offset-slate-200')).toEqual([{ rule: 'E2', n: 3 }])
    expect(driftIn('border-l-primary ring-offset-background')).toEqual([])
  })
  // A bare marker must not become a free opt-out.
  it('a reasoned // ewds-ok: excuses a site; a marker without a reason does not', () => {
    expect(EWDS_RULES.scan(fx('optout'))).toHaveLength(EWDS_RULES.selfTest.optout)
    expect(EWDS_RULES.scan("// ewds-ok:\nconst a = 'text-gray-500'")).toHaveLength(1)
    expect(EWDS_RULES.scan("// ewds-ok: print sheet\nconst a = 'text-gray-500'")).toHaveLength(0)
  })
})
