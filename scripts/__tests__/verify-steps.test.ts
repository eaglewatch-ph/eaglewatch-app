import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { CI_NPM_GUARDS, GUARD_SCRIPTS, QUEUE_WAIT_FULL_MS, QUEUE_WAIT_QUICK_MS, STEPS, compareSupabaseCli, parseCiSupabasePin, parseSupabaseCliVersion, retriedTestWarnings, runVerify, stackFreshnessPartialWarnings, supabaseCliPinWarnings } from '../verify.mjs'
import { sqlArmsTimeoutMs } from '../lib/sql-arms-step.mjs'
import { retriedTests } from '../verify-vitest-flaky-reporter.mjs'
import { loadConfig } from '../pipeline/lib/config.mjs'
import { missingCompilerMessage, parseTypecheckArgs, selectedCompiler, typecheckPlan } from '../lib/typecheck-compiler.mjs'

// scripts/verify.mjs is the pipeline's definition of "this repo works". It must be a SUPERSET of what CI checks, or an
// agent can ship a change that verify calls green and CI calls red. The static guards are the part most likely to drift
// (a new guard lands in static-guards.yml every few days), so this test reads the workflow and fails closed.

const read = (p: string) => readFileSync(p, 'utf8')
const workflow = read('.github/workflows/static-guards.yml')
const checksYml = read('.github/workflows/checks.yml')
// checks.yml guards: `run: npm run lint:<x>` (lint:hooks is the eslint pass, asserted separately) and any `run: node scripts/check-*.mjs`
const ciNpmGuards = [...checksYml.matchAll(/^\s*run:\s*npm run (lint:[\w-]+)\s*$/gm)].map((m) => m[1]).filter((g) => g !== 'lint:hooks')
const ciChecksNodeGuards = [...checksYml.matchAll(/^\s*run:\s*node\s+(scripts\/(?:check-[\w-]+|pipeline\/workflow-contexts)\.mjs)\s*$/gm)].map((m) => m[1])
// The vendored workflow-contexts guard (scripts/pipeline/, updated by `pipeline vendor`) counts as a guard too.
const ciGuards = [...workflow.matchAll(/^\s*run:\s*node\s+(scripts\/(?:check-[\w-]+|pipeline\/workflow-contexts)\.mjs)\s*$/gm)].map((m) => m[1])

const step = (name: string) => {
  const s = STEPS.find((x: { name: string }) => x.name === name)
  if (!s) throw new Error(`verify has no step "${name}"`)
  return s as { name: string; cmd: string; quick: boolean; quickCmd?: string; lockGroup?: string }
}

describe('verify steps cover CI', () => {
  it('finds the guards in static-guards.yml (a parser that matches nothing would pass vacuously)', () => {
    expect(ciGuards.length).toBeGreaterThanOrEqual(29)
    expect(new Set(ciGuards).size).toBe(ciGuards.length)
  })

  it('the lint step runs every `node scripts/check-*.mjs` CI runs, in the full AND quick commands', () => {
    const full = step('lint').cmd.split(' && ')
    const quick = (step('lint').quickCmd ?? '').split(' && ')
    for (const g of ciGuards) {
      expect(full, `full lint is missing ${g}`).toContain(`node ${g}`)
      expect(quick, `quick lint is missing ${g}`).toContain(`node ${g}`)
    }
  })

  it('GUARD_SCRIPTS has no stale entry (every guard verify runs is still one CI runs)', () => {
    expect([...GUARD_SCRIPTS].sort()).toEqual([...ciGuards].sort())
  })

  it('the lint step runs every `npm run lint:*` guard checks.yml runs (bar lint:hooks), in the full AND quick commands', () => {
    // checks.yml's guards need `npm ci` (AST + shrink-only baselines); a fixed file left in a baseline failed only on CI.
    expect(ciNpmGuards.length).toBeGreaterThanOrEqual(5) // a parser that matches nothing would pass vacuously
    expect(new Set(ciNpmGuards).size).toBe(ciNpmGuards.length)
    // a `node scripts/check-*.mjs` step added to checks.yml must be run by verify as well
    const fullCmd = step('lint').cmd.split(' && ')
    for (const g of ciChecksNodeGuards) expect(fullCmd, `full lint is missing node ${g}`).toContain(`node ${g}`)
    const full = step('lint').cmd.split(' && ')
    const quick = (step('lint').quickCmd ?? '').split(' && ')
    for (const g of ciNpmGuards) {
      expect(full, `full lint is missing npm run ${g}`).toContain(`npm run ${g}`)
      expect(quick, `quick lint is missing npm run ${g}`).toContain(`npm run ${g}`)
    }
  })

  it('CI_NPM_GUARDS has no stale entry, and every entry is a real package.json script', () => {
    expect([...CI_NPM_GUARDS].sort()).toEqual([...ciNpmGuards].sort())
    const scripts = JSON.parse(read('package.json')).scripts
    for (const g of CI_NPM_GUARDS) expect(scripts[g], `package.json has no script ${g}`).toBeTruthy()
  })

  it('the lint step also runs the react-hooks ESLint pass CI runs (checks.yml: npm run lint:hooks)', () => {
    expect(read('.github/workflows/checks.yml')).toMatch(/run:\s*npm run lint:hooks\b/)
    expect(step('lint').cmd.split(' && ')).toContain('npm run lint:hooks')
  })

  it('quick lint runs the react-hooks ESLint pass on the changed files only (never the whole-tree lint:hooks)', () => {
    const quick = (step('lint').quickCmd ?? '').split(' && ')
    expect(quick.at(-1)).toBe('node scripts/verify-quick-hooks-lint.mjs')
    expect(quick).not.toContain('npm run lint:hooks')
    expect(read('scripts/verify-quick-hooks-lint.mjs')).toMatch(/--max-warnings=0/)
  })

  it('typecheck uses the memory limit CI uses (checks.yml)', () => {
    const limit = /NODE_OPTIONS:\s*['"]?(--max-old-space-size=\d+)/.exec(read('.github/workflows/checks.yml'))?.[1]
    expect(limit, 'checks.yml no longer sets NODE_OPTIONS for tsc; update this test').toBeTruthy()
    expect((step('typecheck') as { env?: Record<string, string> }).env?.NODE_OPTIONS).toBe(limit)
  })

  it('keeps the step names pipeline.yml expects, in order', () => {
    expect(STEPS.map((s: { name: string }) => s.name)).toEqual([
      'install', 'typecheck', 'lint', 'unit', 'sql-arms', 'db', 'db-grants', 'build', 'e2e',
    ])
  })

  it('sql-arms gets its slot-queue wait on top of a 60-minute run budget, so queueing is never a timeout', () => {
    // The step reads the knob of the environment verify runs in (a user may set SQLARMS_SLOT_WAIT_MIN), so the step is
    // compared with the same function over the same env, and the function is pinned over explicit envs.
    const s = step('sql-arms') as { timeoutMs?: number }
    expect(s.timeoutMs).toBe(sqlArmsTimeoutMs(process.env))
    expect(sqlArmsTimeoutMs({})).toBe(45 * 60_000 + 60 * 60_000)
    expect(sqlArmsTimeoutMs({ SQLARMS_SLOT_WAIT_MIN: '60' })).toBe(120 * 60_000)
    // a bad knob falls back to the default budget here; the step itself then refuses it (exit 2) with the reason
    expect(sqlArmsTimeoutMs({ SQLARMS_SLOT_WAIT_MIN: '0' })).toBe(45 * 60_000 + 60 * 60_000)
  })

  it('quick mode is typecheck + lint + unit only; every database step shares the db lock', () => {
    expect(STEPS.filter((s: { quick: boolean }) => s.quick).map((s: { name: string }) => s.name)).toEqual(['typecheck', 'lint', 'unit'])
    for (const name of ['db', 'db-grants', 'build', 'e2e']) expect(step(name).lockGroup, name).toBe('db')
  })

  it('db-grants bundles every post-replay database check migration-replay.yml runs, on the same db container', () => {
    const ci = read('.github/workflows/migration-replay.yml')
    for (const script of [
      'check-placeholder-history.mjs --docker',
      'check-orphan-photo-refs.mjs --docker',
      'snapshot-policies.mjs --check --docker',
      'check-ai-grammar-read-all.mjs --docker',
      'audit-rls-admin-tier.mjs --docker',
    ]) {
      const re = new RegExp(`^\\s*run: node scripts/${script.replace(/\./g, '\\.')}\\s*$`, 'm')
      expect(ci, `migration-replay.yml no longer runs ${script}; update this test`).toMatch(re)
    }
    const container = /--docker=(supabase_db_[\w-]+)/.exec(step('db-grants').cmd)?.[1]
    expect(container).toBeTruthy()
    // One command line, in CI's order, all on the dedicated stack's container (a bare --docker would pick any running supabase_db_*).
    expect(step('db-grants').cmd).toBe([
      `node scripts/check-relation-grants.mjs --docker=${container}`,
      `node scripts/check-placeholder-history.mjs --docker=${container}`,
      `node scripts/check-orphan-photo-refs.mjs --docker=${container}`,
      `node scripts/snapshot-policies.mjs --check --docker=${container}`,
      `node scripts/check-ai-grammar-read-all.mjs --docker=${container}`,
      `node scripts/audit-rls-admin-tier.mjs --docker=${container}`,
      'node scripts/check-postgrest-embeds.mjs',
    ].join(' && '))
    // the embed probe talks HTTP, so the step carries an env provider for the stack URL and service key (build/e2e get theirs the same way)
    expect(typeof (step('db-grants') as { env?: unknown }).env).toBe('function')
    // and CI runs the same script in its own workflow (embed-probe.yml)
    expect(read('.github/workflows/embed-probe.yml')).toMatch(/^\s*run: node scripts\/check-postgrest-embeds\.mjs\s*$/m)
    // a step added to the db lock group would change expected_steps; the checks must not need one
    expect(STEPS.map((s: { name: string }) => s.name).filter((n: string) => /placeholder|orphan|policy|admin-tier/.test(n))).toEqual([])
  })
})

// ── warnings: the local Supabase CLI vs the CI pin, and tests that needed a retry ───────────────────────────────────────
// Advisories only — neither may ever fail a run — so what these pin is that they are DETECTED (a parser that quietly returns
// "no drift" would silence the warning forever) and that they land in the report.

const E2E_PIN_YML = [
  'jobs:',
  '  e2e:',
  '    steps:',
  '      - name: Install Supabase CLI',
  '        uses: supabase/setup-cli@v1',
  '        with:',
  '          # PINNED: version: 9.9.9 broke the replay; version: 8.8.8 was fine',
  '          version: 2.105.0',
  '      - name: Next step',
  '        uses: actions/setup-node@v4',
  '        with:',
  '          version: 7.7.7',
].join('\n')

describe('parseCiSupabasePin', () => {
  it('reads the pin out of the REAL workflows (and the three pins are in lockstep)', () => {
    const pins = ['e2e.yml', 'migration-replay.yml', 'tap-target-measure.yml'].map((f) => parseCiSupabasePin(read(`.github/workflows/${f}`)))
    expect(pins[0]).toMatch(/^\d+\.\d+\.\d+$/)
    expect(pins).toEqual([pins[0], pins[0], pins[0]])
  })
  it('takes the version of the setup-cli step, not a comment or a later step', () => {
    expect(parseCiSupabasePin(E2E_PIN_YML)).toBe('2.105.0')
  })
  it('handles `- uses:` as the first key, quotes, and a trailing comment', () => {
    const y = ['    steps:', '      - uses: supabase/setup-cli@v1', '        with:', '          version: "2.105.0" # pinned', '      - uses: x/y@v1', '        with:', '          version: 1.1.1'].join('\n')
    expect(parseCiSupabasePin(y)).toBe('2.105.0')
  })
  it('does not leak into the NEXT step when the setup-cli step has no version', () => {
    const y = ['    steps:', '      - uses: supabase/setup-cli@v1', '      - uses: actions/setup-node@v4', '        with:', '          version: 7.7.7'].join('\n')
    expect(parseCiSupabasePin(y)).toBeNull()
  })
  it('returns null when there is no setup-cli step at all', () => {
    expect(parseCiSupabasePin('jobs:\n  x:\n    steps:\n      - run: echo\n')).toBeNull()
    expect(parseCiSupabasePin('')).toBeNull()
  })
})

describe('parseSupabaseCliVersion', () => {
  it.each([
    ['2.118.0\n', '2.118.0'],
    ['2.118.0\nA new version of Supabase CLI is available: v2.120.0 (currently installed v2.118.0)\nWe recommend updating', '2.118.0'],
    ['v2.118.0', '2.118.0'],
    ['supabase 2.118.0', '2.118.0'],
    ['A new version of Supabase CLI is available: v2.120.0 (currently installed v2.118.0)', null], // a notice is not the version
    ['command not found: supabase', null],
    ['', null],
  ])('%j → %j', (output, want) => {
    expect(parseSupabaseCliVersion(output)).toBe(want)
  })
})

describe('compareSupabaseCli', () => {
  it('is silent when local equals the pin', () => {
    expect(compareSupabaseCli('2.105.0', '2.105.0')).toEqual([])
    expect(compareSupabaseCli('v2.105.0', '2.105.0')).toEqual([])
  })
  it('warns, naming both versions, when they differ', () => {
    expect(compareSupabaseCli('2.105.0', '2.118.0')).toEqual(['local supabase CLI 2.118.0 differs from CI pin 2.105.0: local db results may differ from CI'])
  })
  it('floating pins match by prefix', () => {
    expect(compareSupabaseCli('2.105.x', '2.105.3')).toEqual([])
    expect(compareSupabaseCli('2.105.x', '2.118.0')).toHaveLength(1)
    expect(compareSupabaseCli('2.x', '2.118.0')).toEqual([])
    expect(compareSupabaseCli('2.1.x', '2.118.0')).toHaveLength(1) // 2.1 is not a prefix of 2.118
  })
  it('SAYS SO when the pin or the local version cannot be read (never a silent pass)', () => {
    expect(compareSupabaseCli(null, '2.118.0')[0]).toMatch(/could not find the CI supabase CLI pin/)
    expect(compareSupabaseCli('2.105.0', null)[0]).toMatch(/could not read the local supabase CLI version/)
    expect(compareSupabaseCli(null, null)).toHaveLength(2)
    expect(compareSupabaseCli('latest', '2.118.0')[0]).toMatch(/not a version number/)
  })
})

describe('supabaseCliPinWarnings', () => {
  const withWorkflow = (yml: string | null) => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-pin-'))
    if (yml !== null) {
      mkdirSync(join(dir, '.github', 'workflows'), { recursive: true })
      writeFileSync(join(dir, '.github', 'workflows', 'e2e.yml'), yml)
    }
    return dir
  }
  const cli = (code: number, stdout: string) => () => ({ code, stdout, stderr: '' })
  it('warns on drift, stays silent on a match, and says so when e2e.yml or the CLI is unreadable', () => {
    const dir = withWorkflow(E2E_PIN_YML)
    try {
      expect(supabaseCliPinWarnings({ cwd: dir, run: cli(0, '2.118.0\n') })).toEqual(['local supabase CLI 2.118.0 differs from CI pin 2.105.0: local db results may differ from CI'])
      expect(supabaseCliPinWarnings({ cwd: dir, run: cli(0, '2.105.0\n') })).toEqual([])
      expect(supabaseCliPinWarnings({ cwd: dir, run: cli(127, '') })[0]).toMatch(/could not read the local supabase CLI version/)
    } finally { rmSync(dir, { recursive: true, force: true }) }
    const none = withWorkflow(null)
    try {
      expect(supabaseCliPinWarnings({ cwd: none, run: cli(0, '2.105.0') })[0]).toMatch(/could not find the CI supabase CLI pin/)
    } finally { rmSync(none, { recursive: true, force: true }) }
  })
})

describe('retried tests become warnings', () => {
  it('retriedTestWarnings: one per test, saying whether it eventually passed', () => {
    const text = JSON.stringify({ version: 1, retried: [
      { file: 'a.test.ts', name: 'flaky x', retryCount: 2, state: 'passed' },
      { file: 'b.test.ts', name: 'flaky y', retryCount: 1, state: 'passed' },
      { file: 'c.test.ts', name: 'broken z', retryCount: 2, state: 'failed' },
    ] })
    expect(retriedTestWarnings(text)).toEqual([
      'flaky: "flaky x" (a.test.ts) needed 2 retries to pass',
      'flaky: "flaky y" (b.test.ts) needed 1 retry to pass',
      'flaky: "broken z" (c.test.ts) failed all 3 attempts',
    ])
    expect(retriedTestWarnings(JSON.stringify({ version: 1, retried: [] }))).toEqual([])
  })
  it('retriedTestWarnings flags an unreadable report instead of passing it as clean', () => {
    expect(retriedTestWarnings('not json')[0]).toMatch(/could not read the retried-tests report/)
    expect(retriedTestWarnings('{}')[0]).toMatch(/no `retried` list/)
  })
  it('the reporter keeps only tests with retryCount > 0', () => {
    const t = (name: string, retryCount: number, state = 'passed') => ({ fullName: name, diagnostic: () => ({ retryCount }), result: () => ({ state }) })
    const mods = [{ relativeModuleId: 'x.test.ts', children: { allTests: () => [t('ok', 0), t('flaky', 2), t('dead', 2, 'failed')] } }, { relativeModuleId: 'y.test.ts', children: { allTests: () => [t('fine', 0)] } }]
    expect(retriedTests(mods)).toEqual([
      { file: 'x.test.ts', name: 'flaky', retryCount: 2, state: 'passed' },
      { file: 'x.test.ts', name: 'dead', retryCount: 2, state: 'failed' },
    ])
    expect(retriedTests([])).toEqual([])
  })
  it('the unit step keeps --retry=2 and is wired to the reporter and the file verify reads back', () => {
    const unit = step('unit') as { cmd: string; warnFile?: string; warnFrom?: unknown; quickCmd?: string }
    expect(unit.cmd).toContain('--retry=2')
    expect(unit.cmd).toContain('--reporter=default') // keeps the normal console output
    expect(unit.cmd).toContain('--reporter=./scripts/verify-vitest-flaky-reporter.mjs')
    expect(existsSync('scripts/verify-vitest-flaky-reporter.mjs')).toBe(true)
    expect(unit.warnFile).toBe('.verify/vitest-retried.json')
    expect(read('scripts/verify-vitest-flaky-reporter.mjs')).toContain(unit.warnFile)
    expect(unit.warnFrom).toBe(retriedTestWarnings)
    // quick mode: the same reporter is passed by verify-quick-unit.mjs, and verify reads the file for the quick step too
    expect((unit as { quickWritesWarnFile?: boolean }).quickWritesWarnFile).toBe(true)
    const quickScript = read('scripts/verify-quick-unit.mjs')
    expect(quickScript).toContain('--reporter=default')
    expect(quickScript).toContain('--reporter=./scripts/verify-vitest-flaky-reporter.mjs')
  })
  it('the db step is wired to the CLI pin check', () => {
    expect((step('db') as { warnBefore?: unknown }).warnBefore).toBe(supabaseCliPinWarnings)
  })
  it('the steps that use the dedicated stack (not db itself) are wired to the --only freshness check', () => {
    for (const name of ['db-grants', 'build', 'e2e']) expect((step(name) as { warnBeforePartial?: unknown }).warnBeforePartial).toBe(stackFreshnessPartialWarnings)
    expect((step('db') as { warnBeforePartial?: unknown }).warnBeforePartial).toBeUndefined()
  })
  it('stackFreshnessPartialWarnings runs nothing when db is selected, and reads the ledger otherwise', () => {
    const calls: string[] = []
    const run = (cmd: string) => { calls.push(cmd); return { code: 0, stdout: JSON.stringify({ migrations: [{ local: '1' }] }), stderr: '' } }
    expect(stackFreshnessPartialWarnings({ cwd: '/x', selected: [step('db'), step('db-grants')] as never, run })).toEqual([])
    expect(calls).toEqual([])
    const w = stackFreshnessPartialWarnings({ cwd: '/x', selected: [step('db-grants'), step('e2e')] as never, run })
    expect(w[0]).toMatch(/1 of this branch's migrations missing.*re-run with --only db,db-grants,e2e/)
    expect(calls).toHaveLength(1)
  })
})

describe('runVerify records warnings in the report without failing the run', () => {
  const sink = () => { let s = ''; return { write: (x: string) => { s += x; return true }, get text() { return s } } }
  const run = async (steps: unknown[], argv: string[] = [], stale?: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-warn-'))
    if (stale) { mkdirSync(join(dir, '.verify'), { recursive: true }); writeFileSync(join(dir, stale), 'stale') }
    const out = sink()
    try {
      const r = await runVerify({ argv, cwd: dir, env: { PATH: process.env.PATH }, steps, lockDir: join(dir, 'locks'), out, err: sink() })
      return { ...r, out: out.text, report: JSON.parse(readFileSync(join(dir, '.verify', 'report.json'), 'utf8')) }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  const ok = 'node -e "process.exit(0)"'

  it('a warnBefore warning (full mode) is in report.warnings and on the console, and the run still passes', async () => {
    const r = await run([{ name: 'db', cmd: ok, quick: false, lockGroup: 'db', warnBefore: () => ['local supabase CLI 2.118.0 differs from CI pin 2.105.0: local db results may differ from CI'] }])
    expect(r.exitCode).toBe(0)
    expect(r.report.ok).toBe(true)
    expect(r.report.warnings).toEqual([{ step: 'db', message: 'local supabase CLI 2.118.0 differs from CI pin 2.105.0: local db results may differ from CI' }])
    expect(r.out).toMatch(/\[WARN\] db: local supabase CLI 2\.118\.0 differs/)
  })
  it('warnBefore does not run in quick mode, and a clean run has an empty warnings list', async () => {
    const r = await run([{ name: 'db', cmd: ok, quick: true, lockGroup: 'db', warnBefore: () => ['should not appear'] }], ['--quick'])
    expect(r.report.warnings).toEqual([])
    expect(r.out).not.toContain('[WARN]')
  })
  it('a throwing warnBefore is a warning, not a failed run', async () => {
    const r = await run([{ name: 'db', cmd: ok, quick: false, warnBefore: () => { throw new Error('boom') } }])
    expect(r.exitCode).toBe(0)
    expect(r.report.warnings[0].message).toMatch(/warning check failed: boom/)
  })
  it('warnBeforePartial: asked only in a partial run, once per run however many steps share it; never fails the run', async () => {
    let asked = 0
    const warn = ({ selected }: { selected: { name: string }[] }) => { asked++; return [`stack differs (selected: ${selected.map((s) => s.name).join(',')})`] }
    const steps = [
      { name: 'a', cmd: ok, quick: true, lockGroup: 'db', warnBeforePartial: warn },
      { name: 'b', cmd: ok, quick: true, lockGroup: 'db', warnBeforePartial: warn },
    ]
    const partial = await run(steps, ['--only', 'a,b'])
    expect(partial.exitCode).toBe(0)
    expect(partial.report.warnings).toEqual([{ step: 'a', message: 'stack differs (selected: a,b)' }])
    expect(asked).toBe(1)
    expect((await run(steps)).report.warnings).toEqual([]) // full
    expect((await run(steps, ['--quick'])).report.warnings).toEqual([]) // quick
    expect(asked).toBe(1)
    const threw = await run([{ name: 'a', cmd: ok, warnBeforePartial: () => { throw new Error('boom') } }], ['--only', 'a'])
    expect(threw.exitCode).toBe(0)
    expect(threw.report.warnings[0].message).toMatch(/warning check failed: boom/)
  })
  it('a warnBeforePartial that is not a function is a usage error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-warn-'))
    try {
      const r = await runVerify({ argv: [], cwd: dir, env: { PATH: process.env.PATH }, steps: [{ name: 'a', cmd: ok, warnBeforePartial: 'x' }], out: sink(), err: sink() })
      expect(r.exitCode).toBe(2)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('warnFile/warnFrom: the file a step writes becomes warnings; a stale file is removed first; a missing one is flagged', async () => {
    const write = `node -e "require('fs').mkdirSync('.verify',{recursive:true});require('fs').writeFileSync('.verify/w.json','x')"`
    const base = { name: 'unit', quick: false, warnFile: '.verify/w.json', warnFrom: (t: string) => [`saw ${t}`] }
    const wrote = await run([{ ...base, cmd: write }])
    expect(wrote.report.warnings).toEqual([{ step: 'unit', message: 'saw x' }])
    const silent = await run([{ ...base, cmd: ok }], [], '.verify/w.json') // a leftover from an earlier run
    expect(silent.exitCode).toBe(0)
    expect(silent.report.warnings[0].message).toMatch(/\.verify\/w\.json was not written/)
  })
  it('quickWritesWarnFile: the quick command\'s warnFile is read too, so a retried test in quick mode becomes a report warning', async () => {
    const write = `node -e "require('fs').mkdirSync('.verify',{recursive:true});require('fs').writeFileSync('.verify/w.json','x')"`
    const base = { name: 'unit', quick: true, cmd: ok, quickCmd: write, warnFile: '.verify/w.json', warnFrom: (t: string) => [`saw ${t}`] }
    const on = await run([{ ...base, quickWritesWarnFile: true }], ['--quick'])
    expect(on.report.warnings).toEqual([{ step: 'unit', message: 'saw x' }])
    const off = await run([base], ['--quick']) // a quickCmd that is not declared to write the file stays unread
    expect(off.report.warnings).toEqual([])
    const stale = await run([{ ...base, quickCmd: ok, quickWritesWarnFile: true }], ['--quick'], '.verify/w.json') // removed before the run
    expect(stale.report.warnings[0].message).toMatch(/\.verify\/w\.json was not written/)
  })
  it('quickWritesWarnFile must be a boolean', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-warn-'))
    try {
      const r = await runVerify({ argv: [], cwd: dir, env: { PATH: process.env.PATH }, steps: [{ name: 'a', cmd: ok, quickWritesWarnFile: 'yes' }], out: sink(), err: sink() })
      expect(r.exitCode).toBe(2)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('the real quick unit script: a clean "nothing changed" skip writes an empty retried list, so verify warns nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-quick-skip-'))
    try {
      // Same shape as verify-sql-arms-skip.test.ts: a failed git setup throws here, not as a puzzling "merge-base" miss later.
      const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      git('init', '-q')
      writeFileSync(join(dir, 'a.txt'), 'a')
      git('add', 'a.txt')
      git('commit', '-q', '-m', 'init')
      git('update-ref', 'refs/remotes/origin/main', 'HEAD')
      const script = join(process.cwd(), 'scripts', 'verify-quick-unit.mjs')
      const unit = { name: 'unit', cmd: ok, quick: true, quickCmd: `node ${JSON.stringify(script)}`, quickWritesWarnFile: true, warnFile: '.verify/vitest-retried.json', warnFrom: retriedTestWarnings }
      const out = sink()
      const r = await runVerify({ argv: ['--quick'], cwd: dir, env: { PATH: process.env.PATH }, steps: [unit], lockDir: join(dir, 'locks'), out, err: sink() })
      const report = JSON.parse(readFileSync(join(dir, '.verify', 'report.json'), 'utf8'))
      expect(readFileSync(join(dir, '.verify', 'logs', 'unit.log'), 'utf8')).toContain('nothing changed')
      expect(r.exitCode).toBe(0)
      expect(report.warnings).toEqual([])
      expect(JSON.parse(readFileSync(join(dir, '.verify', 'vitest-retried.json'), 'utf8'))).toEqual({ version: 1, retried: [] })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  // #2138: started from a subdirectory the script read root-relative `git diff` paths against that cwd and wrote its retried-tests
  // file under it. It now anchors on `git rev-parse --show-toplevel` run in the cwd (NOT on the script's own location: the tests here
  // run the real script against a temp repo).
  it('the real quick unit script run from a subdirectory works from the repo root: the skip file lands at the root, not in the subdirectory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-quick-sub-'))
    try {
      const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      git('init', '-q')
      mkdirSync(join(dir, 'sub', 'deeper'), { recursive: true })
      writeFileSync(join(dir, 'sub', 'deeper', 'a.txt'), 'a')
      git('add', 'sub/deeper/a.txt')
      git('commit', '-q', '-m', 'init')
      git('update-ref', 'refs/remotes/origin/main', 'HEAD')
      const script = join(process.cwd(), 'scripts', 'verify-quick-unit.mjs')
      const out = execFileSync('node', [script], { cwd: join(dir, 'sub', 'deeper'), env: { PATH: process.env.PATH, NODE_ENV: 'test' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      expect(out).toContain('nothing changed')
      expect(JSON.parse(readFileSync(join(dir, '.verify', 'vitest-retried.json'), 'utf8'))).toEqual({ version: 1, retried: [] })
      expect(existsSync(join(dir, 'sub', 'deeper', '.verify'))).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  // #2138, R1-S1: the clean-repo case above returns at the skip branch, before `exists`, the `git ls-files` scan-test discovery and the Vitest spawn.
  // Here a scan test is committed in the base (origin/main) and only a source file changes, both ABOVE the start directory. The scan test is
  // therefore NOT a changed path (a changed, still-existing test file would count as a source on its own), so it reaches Vitest only if the
  // whole-repo `git ls-files` scan discovery finds it. A stub `npx` (first on PATH, so no real Vitest or install runs)
  // records its argv and cwd. Without the chdir to the repo root both paths fail `exists` / are never found and the run is a green no-op.
  it('the real quick unit script run from a subdirectory still hands the changed source file and the whole-repo scan test to Vitest, from the repo root', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-quick-sub-run-'))
    const bin = mkdtempSync(join(tmpdir(), 'verify-quick-stub-')) // outside the repo: an untracked stub would count as a change
    try {
      const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      git('init', '-q')
      mkdirSync(join(dir, 'sub', 'deeper'), { recursive: true })
      writeFileSync(join(dir, 'sub', 'deeper', 'a.txt'), 'a')
      mkdirSync(join(dir, '__tests__'), { recursive: true })
      writeFileSync(join(dir, '__tests__', 'scan.test.ts'), "import { readdirSync } from 'node:fs'\nreaddirSync('.')\n")
      git('add', 'sub/deeper/a.txt', '__tests__/scan.test.ts')
      git('commit', '-q', '-m', 'init')
      git('update-ref', 'refs/remotes/origin/main', 'HEAD')
      mkdirSync(join(dir, 'lib'), { recursive: true })
      writeFileSync(join(dir, 'lib', 'changed.ts'), 'export const changed = 1\n')
      git('add', 'lib/changed.ts')
      git('commit', '-q', '-m', 'source above the start directory')
      const record = join(bin, 'npx-call.txt')
      writeFileSync(join(bin, 'npx'), `#!/bin/sh\n{ pwd -P; printf '%s\\n' "$@"; } > ${JSON.stringify(record)}\nexit 0\n`, { mode: 0o755 })
      const script = join(process.cwd(), 'scripts', 'verify-quick-unit.mjs')
      const out = execFileSync('node', [script], { cwd: join(dir, 'sub', 'deeper'), env: { PATH: `${bin}:${process.env.PATH}`, NODE_ENV: 'test' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      expect(out).toContain('1 changed path(s)')
      expect(out).toContain('1 source file(s) + 1 whole-repo scan test(s)')
      expect(out).not.toContain('nothing changed')
      const [cwd, ...args] = readFileSync(record, 'utf8').split('\n').filter(Boolean)
      expect(cwd).toBe(realpathSync(dir))
      expect(args.slice(0, 2)).toEqual(['vitest', 'related'])
      expect(args).toEqual(expect.arrayContaining(['lib/changed.ts', '__tests__/scan.test.ts']))
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(bin, { recursive: true, force: true }) }
  })
  it('the real quick unit script outside a git repo keeps its fail-closed behaviour (unknown merge-base: exit 1, "git fetch origin main")', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-quick-nogit-'))
    try {
      const script = join(process.cwd(), 'scripts', 'verify-quick-unit.mjs')
      let status = 0
      let stderr = ''
      try {
        execFileSync('node', [script], { cwd: dir, env: { PATH: process.env.PATH, NODE_ENV: 'test', GIT_CEILING_DIRECTORIES: dirname(dir) }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (e) {
        status = (e as { status: number }).status
        stderr = String((e as { stderr: string }).stderr)
      }
      expect(status).toBe(1)
      expect(stderr).toContain('git fetch origin main')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('a step with warnFile but no warnFrom (or the reverse) is a usage error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-warn-'))
    try {
      const r = await runVerify({ argv: [], cwd: dir, env: { PATH: process.env.PATH }, steps: [{ name: 'a', cmd: ok, warnFile: 'x' }], out: sink(), err: sink() })
      expect(r.exitCode).toBe(2)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

// ── the heavy-check queue (scripts/run-heavy.mjs, scripts/lib/heavy-slots.mjs) ──────────────────────────────────────────
describe('verify and the heavy-check queue', () => {
  const heavy = (name: string) => (step(name) as { heavy?: boolean }).heavy
  it('typecheck goes through the one compiler selection in both modes (verify full, verify quick, npm run typecheck, CI); the heavy steps are flagged', () => {
    expect(step('typecheck').cmd).toBe('node scripts/run-heavy.mjs --typecheck')
    expect(step('typecheck').quickCmd).toBe('node scripts/run-heavy.mjs --typecheck --quick')
    const scripts = JSON.parse(read('package.json')).scripts
    expect(scripts.typecheck).toBe(step('typecheck').cmd)
    expect(scripts['typecheck:ts5']).toBe('node scripts/run-heavy.mjs --typecheck --compiler ts5')
    // CI's step keeps its name (the merge proof matches it) and calls the npm script, never a bare compiler
    const tscStep = checksYml.split('\n      - name: ').find((b) => b.startsWith('tsc --noEmit\n'))
    expect(tscStep, 'checks.yml has no step named exactly `tsc --noEmit`').toBeTruthy()
    expect(tscStep).toContain('npm run typecheck -- --diagnostics')
    for (const name of ['typecheck', 'lint', 'unit', 'build']) expect(heavy(name), name).toBe(true)
    for (const name of ['install', 'sql-arms', 'db', 'db-grants', 'e2e']) expect(heavy(name), name).toBeUndefined()
  })
  it('no verify step launches a bare tsc / eslint / next build', () => {
    for (const s of STEPS as { cmd: string; quickCmd?: string }[]) {
      for (const c of [s.cmd, s.quickCmd ?? '']) expect(c.replace(/run-heavy\.mjs (?:--kind \w+ )?\S+/g, 'run-heavy'), c).not.toMatch(/(?:^|[ &;])(?:npx )?(?:tsc|eslint)\b|next build/)
    }
  })
  it('package.json build and the cold-start smoke build go through run-heavy', () => {
    expect(JSON.parse(read('package.json')).scripts.build).toMatch(/^node scripts\/run-heavy\.mjs next build /)
    expect(read('scripts/smoke-cold-start.mjs')).toMatch(/run-heavy\.mjs/)
  })
  // Phase 5 un-vendored stop-verify (the retired Stop hook's script) and dropped its queue allowance from pipeline.yml.
  it('the retired Stop hook is gone for good: no stop-verify script, no stop_queue_wait_minutes, quick waits less than full', async () => {
    expect(existsSync('scripts/pipeline/stop-verify.mjs')).toBe(false)
    const loaded = await loadConfig(process.cwd())
    expect(loaded.ok, String(loaded.errors)).toBe(true)
    expect(loaded.config.verify.stop_queue_wait_minutes ?? 0).toBe(0)
    expect(QUEUE_WAIT_FULL_MS).toBeGreaterThan(QUEUE_WAIT_QUICK_MS)
  })
  // Pipeline revision Phase 1 (Mac load): no hook runs verify at the end of a turn. Every open terminal used to run
  // verify --quick after each reply; agents now run it themselves and CI does the full proof.
  it('no hook runs verify or other checks at the end of a turn', () => {
    const hooks = JSON.parse(read('.claude/settings.json')).hooks ?? {}
    // Any hook event, not just Stop: a check moved to SubagentStop or PostToolUse would load the Mac the same way.
    // A lightweight unrelated hook stays allowed.
    expect(JSON.stringify(hooks)).not.toMatch(/stop-verify|verify(-quick-unit)?\.mjs|\bvitest\b|\btsc\b|\beslint\b|npm (run|test)/)
  })

  const sink = () => { let s = ''; return { write: (x: string) => { s += x; return true }, get text() { return s } } }
  const runOne = async (steps: unknown[], argv: string[] = []) => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-heavy-'))
    const out = sink()
    try {
      const r = await runVerify({ argv, cwd: dir, env: { PATH: process.env.PATH }, steps, lockDir: join(dir, 'locks'), out, err: sink() })
      const logs: Record<string, string> = {}
      for (const x of steps as { name: string }[]) {
        try { logs[x.name] = readFileSync(join(dir, '.verify', 'logs', `${x.name}.log`), 'utf8') } catch { /* step never ran */ }
      }
      return { ...r, out: out.text, logs, report: JSON.parse(readFileSync(join(dir, '.verify', 'report.json'), 'utf8')) as { steps: { status: string; errorExcerpt?: string }[] } }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  const echoWait = 'node -e "console.log(process.env.EW_HEAVY_MAX_WAIT_MS ?? \'unset\')"'

  it('a heavy step gets a bounded queue wait (5 min quick / 15 min full); other steps get none', async () => {
    const wait = (r: { logs: Record<string, string> }, name: string) => r.logs[name].trim()
    const quick = await runOne([{ name: 'a', cmd: echoWait, quick: true, heavy: true }, { name: 'b', cmd: echoWait, quick: true }], ['--quick'])
    expect(wait(quick, 'a')).toBe(String(QUEUE_WAIT_QUICK_MS))
    expect(wait(quick, 'b')).toBe('') // cleared: no bound
    const full = await runOne([{ name: 'a', cmd: echoWait, quick: true, heavy: true }])
    expect(wait(full, 'a')).toBe(String(QUEUE_WAIT_FULL_MS))
  })

  // This file itself runs inside verify's heavy `unit` step, which exports the full-mode bound. The child env is
  // always merged over process.env (proc.mjs), so a non-heavy step must clear the bound explicitly or it inherits it.
  it('a non-heavy step never inherits a queue bound from an outer verify', async () => {
    const before = process.env.EW_HEAVY_MAX_WAIT_MS
    process.env.EW_HEAVY_MAX_WAIT_MS = '900000'
    try {
      const r = await runOne([{ name: 'b', cmd: echoWait, quick: true }], ['--quick'])
      expect(r.logs.b.trim()).toBe('')
    } finally {
      if (before === undefined) delete process.env.EW_HEAVY_MAX_WAIT_MS
      else process.env.EW_HEAVY_MAX_WAIT_MS = before
    }
  })

  it('exit 75 from a heavy step reads as queue busy, not as a failed check', async () => {
    const r = await runOne([{ name: 'a', cmd: 'node -e "console.error(\'heavy-check queue busy (waited 5m)\'); process.exit(75)"', quick: true, heavy: true }])
    expect(r.exitCode).not.toBe(0)
    expect(r.out).toMatch(/\[FAIL\] a \(exit 75, queue busy,/)
    expect(r.report.steps[0].errorExcerpt).toMatch(/queue busy: the check did not run, it did not fail/)
  })
})

// ── the type-check compiler selection (scripts/lib/typecheck-compiler.mjs, #2992) ─────────────────────────────────────────
describe('type-check compiler selection', () => {
  it('ts7 is the default and runs cold the same way in full and quick mode; ts5 keeps quick\'s incremental cache', () => {
    expect(selectedCompiler({})).toBe('ts7')
    expect(selectedCompiler({ TYPECHECK_COMPILER: 'ts5' })).toBe('ts5')
    expect(() => selectedCompiler({ TYPECHECK_COMPILER: 'ts6' })).toThrow(/ts5 or ts7/)
    const full7 = typecheckPlan({ compiler: 'ts7' })
    expect(full7).toEqual(typecheckPlan({ compiler: 'ts7', quick: true }))
    expect(full7.kind).toBe('tsc7')
    // TS 7 is queued as the NATIVE executable, never the node launcher (its process.execve() would drop the queue's flock: R1-B1)
    expect(full7.command).toMatch(/@typescript\/typescript-[a-z0-9]+-[a-z0-9]+\/lib\/tsc$/)
    expect(full7.args).toEqual(['--noEmit', '--incremental', 'false', '--checkers', '1'])
    expect(typecheckPlan({ compiler: 'ts5' }).args).toEqual(['node_modules/typescript/bin/tsc', '--noEmit'])
    const quick5 = typecheckPlan({ compiler: 'ts5', quick: true })
    expect(quick5.kind).toBe('tsc')
    expect(quick5.args).toEqual(['node_modules/typescript/bin/tsc', '--noEmit', '--incremental', '--tsBuildInfoFile', '.verify/tsbuildinfo'])
    // never the `.bin/tsc` name an incremental `npm install` of the alias re-points at TS 7
    expect([full7.command, quick5.args[0]].join()).not.toContain('.bin')
  })

  it('--typecheck takes our flags first and hands everything after them to the compiler untouched', () => {
    expect(parseTypecheckArgs(['--quick', '--compiler', 'ts5', '--diagnostics'])).toEqual({ quick: true, compiler: 'ts5', extra: ['--diagnostics'] })
    expect(parseTypecheckArgs(['--', '--version'])).toEqual({ quick: false, compiler: null, extra: ['--version'] })
    expect(() => parseTypecheckArgs(['--compiler', 'ts9'])).toThrow(/ts5 or ts7/)
  })

  // Catches: a checkout whose `npm ci` never installed the alias failing with a stack trace (or worse, a silent pass).
  it('a compiler that is not installed is named with "run npm ci"; an installed one is not reported', () => {
    const empty = mkdtempSync(join(tmpdir(), 'tc-missing-'))
    try {
      expect(missingCompilerMessage('ts7', empty)).toBe('typescript7 missing: run npm ci (expected node_modules/typescript7/bin/tsc)')
      expect(missingCompilerMessage('ts5', empty)).toMatch(/^typescript missing: run npm ci/)
      expect(missingCompilerMessage('ts7', process.cwd())).toBeNull()
      expect(missingCompilerMessage('ts5', process.cwd())).toBeNull()
    } finally { rmSync(empty, { recursive: true, force: true }) }
  })

  // Catches (R1-S1): `npm ci` on a platform whose native package is absent (or --omit=optional) passing the launcher-only check and then
  // dying with the launcher's stack trace instead of the documented exit 69 + "run npm ci".
  it('a TS 7 launcher without its native platform package is "missing: run npm ci" (run-heavy turns that into exit 69 before launching)', () => {
    const root = mkdtempSync(join(tmpdir(), 'tc-nonative-'))
    try {
      mkdirSync(join(root, 'node_modules', 'typescript7', 'bin'), { recursive: true })
      writeFileSync(join(root, 'node_modules', 'typescript7', 'package.json'), '{"name":"typescript","version":"7.0.2"}')
      writeFileSync(join(root, 'node_modules', 'typescript7', 'bin', 'tsc'), '')
      expect(missingCompilerMessage('ts7', root)).toMatch(/@typescript\/typescript-\w+-\w+ .*missing: run npm ci/)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  // Catches (R1-B3): the documented rollback (TYPECHECK_COMPILER=ts5 on the tsc7 step) leaves that step's id and success outcome
  // unchanged, so the parity sample would compare TS 5.9 with itself and count it as parity evidence.
  it('the tsc7 step exports the compiler it really ran, and the parity sample requires ts7 from it', () => {
    const out = mkdtempSync(join(tmpdir(), 'tc-output-'))
    try {
      const log = join(out, 'tsc.log')
      writeFileSync(log, 'Memory used:    4523282K\nTotal time:       23.340s\n')
      for (const [env, expected] of [[{}, 'compiler=ts7'], [{ TYPECHECK_COMPILER: 'ts5' }, 'compiler=ts5']] as const) {
        const file = join(out, `out-${expected}`)
        const r = spawnSync(process.execPath, ['scripts/tsc-memory-report.mjs', log, '0'], {
          encoding: 'utf8', env: { ...process.env, TYPECHECK_COMPILER: '', ...env, GITHUB_OUTPUT: file, GITHUB_STEP_SUMMARY: '' },
        })
        expect(r.status, r.stderr).toBe(0)
        expect(readFileSync(file, 'utf8').trim()).toBe(expected)
      }
    } finally { rmSync(out, { recursive: true, force: true }) }
    const parity = /- name: TS 5\.9 parity sample[\s\S]*?\n      - name: /.exec(checksYml)?.[0] ?? ''
    expect(parity).toMatch(/\bif:.*steps\.tsc7\.outputs\.compiler == 'ts7'/)
  })

  // Catches (R1-B4, R1-B5): an 8-minute step timeout cancelling the parity step before its classifier ran, and a full TS 5.9
  // compile running on an already-expired sample.
  it('the parity sample checks its expiry first and bounds the TS 5.9 compile below the step timeout', () => {
    const parity = /- name: TS 5\.9 parity sample[\s\S]*?\n      - name: /.exec(checksYml)?.[0] ?? ''
    const expiry = parity.indexOf('ts5-parity-sample.mjs --check-expiry')
    const compile = parity.indexOf('npm run typecheck')
    expect(expiry).toBeGreaterThan(-1)
    expect(compile).toBeGreaterThan(expiry)
    const budget = /timeout (\d+) npm run typecheck/.exec(parity)
    expect(budget, 'the TS 5.9 compile must run under `timeout`').toBeTruthy()
    const stepMinutes = Number(/timeout-minutes:\s*(\d+)/.exec(parity)?.[1])
    expect(Number(budget![1])).toBeLessThan(stepMinutes * 60)
    const check = (day: string) => spawnSync(process.execPath, ['scripts/ts5-parity-sample.mjs', '--check-expiry', day], { encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: '' } })
    expect(check('2026-12-25').status).toBe(0)
    const expired = check('2026-12-26')
    expect(expired.status).toBe(3)
    expect(expired.stdout).toMatch(/TS5-PARITY expired/)
  })

  // The installed binaries, through the real entry point and EXPLICIT selectors, in a throw-away queue dir so it never joins the
  // machine's real heavy-check queue. Catches: the alias hijacking the wrong binary, a rollback that secretly runs TS 7, and the
  // unqualified command ignoring TYPECHECK_COMPILER.
  it('the pinned binaries are 5.9 and 7.0, the unqualified command follows the selection, and the module API stays 5.9', () => {
    const queue = mkdtempSync(join(tmpdir(), 'tc-versions-'))
    const run = (args: string[], extra: Record<string, string> = {}) => {
      const r = spawnSync(process.execPath, ['scripts/run-heavy.mjs', '--typecheck', ...args, '--version'], {
        encoding: 'utf8',
        env: { ...process.env, CI: '', VERCEL: '', EW_HEAVY_HELD: '', EW_HEAVY_QUEUE: '', EW_HEAVY_SLOTS: '', EW_HEAVY_MAX_WAIT_MS: '', TYPECHECK_COMPILER: '', EW_HEAVY_QUEUE_DIR: queue, ...extra },
      })
      expect(r.status, r.stderr).toBe(0)
      return r.stdout.trim()
    }
    try {
      expect(run(['--compiler', 'ts5'])).toMatch(/^Version 5\.9\./)
      expect(run(['--compiler', 'ts7'])).toMatch(/^Version 7\.0\./)
      expect(run([])).toMatch(/^Version 7\.0\./)
      expect(run([], { TYPECHECK_COMPILER: 'ts5' })).toMatch(/^Version 5\.9\./)
      expect(execFileSync(process.execPath, ['-p', "require('typescript').version"], { encoding: 'utf8' })).toMatch(/^5\.9\./)
    } finally { rmSync(queue, { recursive: true, force: true }) }
  }, 60_000)
})
