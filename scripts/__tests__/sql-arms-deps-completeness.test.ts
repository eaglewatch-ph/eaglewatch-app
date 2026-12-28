// HOST-PARITY CONTRACT (header of scripts/lib/sql-arms-completeness.mjs). GitHub's `SQL arms` run stands in for the Mac's at the final
// gate (CI = x86_64 Linux in UTC, Mac = arm64 in Asia/Manila), which is sound only while a spec and its helpers cannot key on the
// host. The real-repo check below, plus the HOST PARITY negative controls, are the ONLY enforcement of that: this file runs inside
// the required "Typecheck + Vitest" check on every PR, so it must stay UNCONDITIONAL (no CI skip, no skipIf) and must not move out
// of that check. Residual: this blocks accidental host keying through the obvious channels; it is not a proof.
import { describe, it, expect, beforeAll } from 'vitest'
import path from 'node:path'
import { needsSqlArms } from '../lib/sql-arms-deps.mjs'
import { checkSqlArmsDeps, KNOWN_RUNNER_FS } from '../lib/sql-arms-completeness.mjs'

type Result = { problems: string[]; observed: string[]; specs: string[]; reads: { path: string; by: string; how: string }[] }
type CliRead = { file: string; fn: string; member: string; arg: string; arg2?: string }
type Opts = { root: string; isCovered: (p: string) => boolean; specDir?: string; runnerEntry?: string | null; knownSpecCliReads?: CliRead[]; knownRunnerFs?: readonly CliRead[] }
const check = checkSqlArmsDeps as (o: Opts) => Promise<Result>
const isCovered = (p: string) => (needsSqlArms as (ps: string[]) => boolean)([p])

const REPO_ROOT = path.resolve(__dirname, '..', '..')
const FIXTURES = path.join(__dirname, 'fixtures', 'sql-arms-completeness')
const RUNNER = 'scripts/verify-sql-arms.mjs'

// The checker records reads through a process-wide readFileSync wrapper, so two checks must never overlap: a read the
// real root's specs make late would be blamed on a fixture root (#1498). Importing every real spec takes ~2 s alone but
// outlived vitest's default 10 s hook timeout in a full PC verify (load ~20); the hook then gave up while the check ran
// on, and the negative controls below started under it. So the hook gets a generous limit, and every fixture check
// first waits for the real one to settle, whatever the hook did.
const REAL_CHECK_TIMEOUT_MS = 180_000
let realCheck: Promise<Result> | undefined

describe('SQL_ARMS_DEP_GLOBS covers everything the sql-arms runner and specs read', () => {
  let real: Result
  beforeAll(async () => {
    // Once only: the checker imports the specs, and a second import in this process would be served from the module
    // cache (no reads), so it refuses a second check of the same root.
    realCheck = check({ root: REPO_ROOT, isCovered })
    real = await realCheck
  }, REAL_CHECK_TIMEOUT_MS)

  it('finds no problem in the real runner, libs and specs', () => {
    expect(real.problems).toEqual([])
  })

  it('checked every spec (not an empty directory)', () => {
    expect(real.specs.length).toBeGreaterThan(40)
  })

  it('observed the known non-spec inputs, and every observed path is covered', () => {
    const observed = new Set(real.observed)
    for (const known of [
      'lib/movements/status-transitions.ts',
      'lib/option-lists/normalisation-cases.json',
      'lib/movements/attachment-ref.fixture.json',
      'lib/storage/media-ref.fixture.json',
      '__tests__/fixtures/sa-corrections/golden.json',
      'docs/superpowers/specs/2026-10-02-store-group-names-rollback.sql',
      'docs/audits/2026-09-16-grant-drift/ci-catalog.json',
      'scripts/lib/store-groups-sql-fixture.mjs',
      'scripts/sql-arms/fixtures/20261008-dar-source-live-defs.sql',
      'docs/runbooks/2026-10-09-rls-admin-tier-pr1-restore.sql',
      'docs/runbooks/2026-10-30-stats-import-days-rollback.sql',
      'docs/runbooks/2026-11-05-stats-import-returns-rollback.sql',
      'docs/runbooks/2026-11-11-stats-import-windows-rollback.sql',
      'docs/runbooks/2026-11-18-return-now-filed-rollback.sql',
      'scripts/rls-admin-tier/dry-run-wrap.mjs',
      RUNNER,
      'scripts/lib/sql-arms-containers.mjs',
      'scripts/lib/sql-arms-attempts.mjs',
      'scripts/lib/sql-arms-exec.mjs',
      'scripts/lib/sql-arms-run-all.mjs',
      'scripts/lib/sql-arms-sentinel.mjs',
      'scripts/lib/sql-arms-slots.mjs',
      'scripts/pipeline/lib/locks.mjs',
    ]) {
      expect(observed.has(known), `${known} was not observed — the recorder went blind`).toBe(true)
    }
    for (const p of real.observed) {
      expect(isCovered(p), `${p} is not covered`).toBe(true)
    }
  })

  it('does not depend on package.json or the lockfile', () => {
    expect(real.observed).not.toContain('package.json')
    expect(real.observed).not.toContain('package-lock.json')
  })
})

// Negative controls. Each fixture is a tiny fake repo root (fixtures/sql-arms-completeness/<case>/) laid out like the
// real one; `lib/not-covered/x.json` exists in it but matches no glob. The same checker runs over it and must be RED.
// A root can be checked once per process (module cache), so results are memoised per case.
describe('negative controls: the checker goes red', () => {
  const memo = new Map<string, Promise<Result>>()
  // Fixtures carry no CLI-only reads unless a case names one (the real KNOWN_SPEC_CLI_READS entry would be stale there).
  const CLI_ENTRY: CliRead = { file: 'scripts/sql-arms/helpers/cli.mjs', fn: '(module)', member: 'readFileSync', arg: 'file' }
  const CLI_CASES: Record<string, CliRead[]> = {
    'cli-read': [CLI_ENTRY],
    'cli-read-unguarded': [CLI_ENTRY],
    'cli-read-or-condition': [CLI_ENTRY],
    'cli-read-local-fn': [CLI_ENTRY],
    'cli-read-destructured': [CLI_ENTRY],
    'cli-read-process-shadow': [CLI_ENTRY],
    'cli-read-stale': [{ ...CLI_ENTRY, arg: 'path' }],
  }
  // The fixtures carry a fake runner but not the pipeline lock library, so only the runner's own entries apply there. The real
  // payloadFrom() lives in scripts/lib/sql-arms-attempts.mjs; the fake runner keeps its own copy, so that entry is re-pointed.
  const FIXTURE_RUNNER_FS = KNOWN_RUNNER_FS.filter((k) => k.file === RUNNER || k.fn === 'payloadFrom').map((k) => ({ ...k, file: RUNNER }))
  const run = (name: string, runnerEntry: string | null = null) => {
    const key = `${name}|${runnerEntry}`
    if (!memo.has(key)) {
      const settled = realCheck?.then(() => undefined, () => undefined) ?? Promise.resolve()
      memo.set(key, settled.then(() => check({ root: path.join(FIXTURES, name), isCovered, runnerEntry, knownSpecCliReads: CLI_CASES[name] ?? [], knownRunnerFs: FIXTURE_RUNNER_FS })))
    }
    return memo.get(key)!
  }
  const text = async (name: string, runnerEntry: string | null = null) => (await run(name, runnerEntry)).problems.join('\n')

  it('is GREEN on a well-formed fixture (so red below means the defect, not the fixture)', async () => {
    const r = await run('ok', RUNNER)
    expect(r.problems).toEqual([])
    expect(r.observed).toEqual(expect.arrayContaining(['supabase/migrations/ok.sql', 'scripts/sql-arms/helpers/h.mjs']))
  })

  const cases: [label: string, dir: string, runnerEntry?: string][] = [
    ['a named import read (import { readFileSync } from node:fs)', 'named-import-read'],
    ['a read inside a transitive helper', 'transitive-helper-read'],
    ['an fs.promises.readFile', 'async-promises-read'],
    ['a callback fs.readFile', 'async-callback-read'],
    ['a named readFile from node:fs/promises', 'async-named-promises-read'],
    ['a dynamic template path', 'dynamic-template-path'],
    ['a payloadFrom pointing at an uncovered file', 'payload-from-uncovered'],
    ['a missing (renamed-away) file', 'missing-file'],
    ['a new fs read in a runner helper', 'runner-helper-read', RUNNER],
    ['an external (npm) import in a spec', 'external-import'],
    ['an external (npm) import in a runner lib', 'runner-external-import', RUNNER],
    ['readdirSync in a spec', 'readdir-in-spec'],
    ['fs.statSync in a spec helper', 'stat-in-helper'],
    ['createReadStream in a spec', 'read-stream'],
    ['a dynamic import() of a computed path', 'dynamic-import-computed'],
    ['process.env in a path', 'env-in-path'],
    ['process.env through a default import and an alias of process', 'env-via-process-alias'],
    ['a read outside the repo', 'outside-repo-read'],
    ['a read call that never runs at import', 'unrun-read-site'],
    ['an uncovered file behind a .ts helper (type-stripped imports are walked)', 'ts-import-transitive'],
    ['a non-js, non-json import (.txt)', 'non-js-import'],
    ['a second runner read with the same argument text', 'runner-second-file-read', RUNNER],
    ['a getter in the spec object', 'spec-getter'],
    ['a function-valued arm field', 'spec-function-field'],
    ['a class instance in the spec object', 'spec-class-instance'],
    ['arms that is not an Array', 'spec-arms-not-array'],
    ['a read under node_modules/', 'node-modules-read'],
    ['a read under .git/', 'git-dir-read'],
    ['a CLI-guarded read with no KNOWN_SPEC_CLI_READS entry', 'cli-read-unlisted'],
    ['an allowance entry on a read outside the import.meta.url guard', 'cli-read-unguarded'],
    ['a stale KNOWN_SPEC_CLI_READS entry (matches no call site)', 'cli-read-stale'],
    ['a CLI guard with an extra || disjunct', 'cli-read-or-condition'],
    ['a CLI guard on a local pathToFileURL look-alike', 'cli-read-local-fn'],
    ['a CLI guard on a destructured pathToFileURL shadowing the import', 'cli-read-destructured'],
    ['a CLI guard on a shadowed process', 'cli-read-process-shadow'],
  ]
  for (const [label, dir, runnerEntry] of cases) {
    it(`RED: ${label}`, async () => {
      const r = await run(dir, runnerEntry ?? null)
      expect(r.problems.length, `${dir} was not detected`).toBeGreaterThan(0)
    })
  }

  // Red for the RIGHT reason, not merely "some problem".
  it('uncovered reads are reported by path, with the fix', async () => {
    for (const dir of ['named-import-read', 'transitive-helper-read', 'async-promises-read', 'async-callback-read', 'async-named-promises-read', 'dynamic-template-path', 'payload-from-uncovered']) {
      const t = await text(dir)
      expect(t, dir).toMatch(/lib\/not-covered\/x\.json: NOT covered by SQL_ARMS_DEP_GLOBS/)
      expect(t, dir).toMatch(/sql-arms-deps\.mjs/)
    }
  })
  it('a missing file is reported as missing', async () => {
    expect(await text('missing-file')).toMatch(/gone\.sql/)
  })
  it('a new runner-helper read is reported against the runner side', async () => {
    expect(await text('runner-helper-read', RUNNER)).toMatch(/new fs use in the runner or a lib/)
  })

  // Priority tickets (short-job priority): the ticket helpers' fs calls in scripts/lib/sql-arms-slots.mjs are classified as queue
  // bookkeeping by the REAL allowlist entries (the fixture carries the same call sites in the same functions). Anything else added
  // to that file is still a new, unclassified read.
  const TICKET_FS = KNOWN_RUNNER_FS.filter((k) => k.file === 'scripts/lib/sql-arms-slots.mjs')
  const withTickets = (name: string) =>
    check({ root: path.join(FIXTURES, name), isCovered, runnerEntry: RUNNER, knownSpecCliReads: [], knownRunnerFs: [...FIXTURE_RUNNER_FS, ...TICKET_FS] })
  it('ticket I/O in the slots lib is classified: all six allowlist entries match exactly their call sites (GREEN)', async () => {
    expect(TICKET_FS).toHaveLength(6)
    await (realCheck?.then(() => undefined, () => undefined) ?? Promise.resolve())
    expect((await withTickets('runner-ticket-io')).problems).toEqual([])
  })
  it('an unrelated new fs call in the same lib is still rejected (RED)', async () => {
    await (realCheck?.then(() => undefined, () => undefined) ?? Promise.resolve())
    const problems = (await withTickets('runner-ticket-io-extra-read')).problems.join('\n')
    expect(problems).toMatch(/new fs use in the runner or a lib: `readFileSync\(file\)` in sneaky/)
  })
  // Two call sites with the same file, function, member and first argument (the vendored lock library's two `renameSync(moved, ...)`
  // arrows) are told apart by an entry's optional `arg2` (the second argument's text).
  const EXEC = 'scripts/lib/sql-arms-exec.mjs'
  const RENAME = { file: EXEC, fn: '(anonymous)', member: 'renameSync', arg: 'moved' }
  // A root can be checked once per process, so each case has its own identical copy of the fixture.
  const withRenames = async (fixture: string, entries: CliRead[]) => {
    await (realCheck?.then(() => undefined, () => undefined) ?? Promise.resolve())
    return (await check({ root: path.join(FIXTURES, fixture), isCovered, runnerEntry: RUNNER, knownSpecCliReads: [], knownRunnerFs: [...FIXTURE_RUNNER_FS, ...entries] })).problems
  }
  it('an entry with arg2 matches exactly the site whose second argument it names (GREEN)', async () => {
    expect(await withRenames('runner-same-key-renames-ok', [{ ...RENAME, arg2: 'guard' }, { ...RENAME, arg2: 'lockPath' }])).toEqual([])
  })
  it('without arg2 two sites sharing one key are ambiguous and reported (RED)', async () => {
    const problems = (await withRenames('runner-same-key-renames-ambiguous', [RENAME])).join('\n')
    expect(problems).toMatch(/KNOWN_RUNNER_FS entry renameSync\(moved\) in \(anonymous\) \(scripts\/lib\/sql-arms-exec\.mjs\) matches 2 call sites, expected exactly 1/)
  })
  it('an arg2 that names no site leaves the real site unclassified and the entry stale (RED)', async () => {
    const problems = (await withRenames('runner-same-key-renames-stale', [{ ...RENAME, arg2: 'guard' }, { ...RENAME, arg2: 'elsewhere' }])).join('\n')
    expect(problems).toMatch(/new fs use in the runner or a lib: `renameSync\(moved\)` in \(anonymous\)/)
    expect(problems).toMatch(/entry renameSync\(moved, elsewhere\) in \(anonymous\) .* matches 0 call sites, expected exactly 1/)
  })
  it('each unsupported shape is named', async () => {
    expect(await text('external-import')).toMatch(/external import/)
    expect(await text('runner-external-import', RUNNER)).toMatch(/external import/)
    expect(await text('readdir-in-spec')).toMatch(/unsupported fs use `readdirSync/)
    expect(await text('stat-in-helper')).toMatch(/unsupported fs use `statSync/)
    expect(await text('read-stream')).toMatch(/unsupported fs use `createReadStream/)
    expect(await text('dynamic-import-computed')).toMatch(/dynamic import\(\) of a computed path/)
    expect(await text('env-in-path')).toMatch(/process\.env/)
    expect(await text('env-via-process-alias')).toMatch(/a\.mjs:5: process\.env[\s\S]*a\.mjs:6: process\.env/)
    expect(await text('outside-repo-read')).toMatch(/outside the repo/)
    expect(await text('unrun-read-site')).toMatch(/ran while the specs were imported/)
    expect(await text('ts-import-transitive')).toMatch(/lib\/not-covered\/y\.ts: NOT covered/)
    expect(await text('non-js-import')).toMatch(/unsupported import extension/)
    expect(await text('runner-second-file-read', RUNNER)).toMatch(/new fs use in the runner or a lib: \x60readFileSync\(file\)\x60 in fixtureFrom/)
    expect(await text('spec-getter')).toMatch(/accessor/)
    expect(await text('spec-function-field')).toMatch(/function/)
    expect(await text('spec-class-instance')).toMatch(/not a plain object/)
    expect(await text('spec-arms-not-array')).toMatch(/arms is not an Array/)
    expect(await text('node-modules-read')).toMatch(/under node_modules\/\.git/)
    expect(await text('git-dir-read')).toMatch(/under node_modules\/\.git/)
  })

  // HOST-PARITY CONTRACT (see the header of scripts/lib/sql-arms-completeness.mjs): one fixture spec per host channel, each must be
  // named on its own line. 'platform' is Codex's exact counterexample.
  const HOST_KEYING: [spec: string, what: RegExp][] = [
    ['platform', /process\.platform/],
    ['platform-bracket', /process\.platform/],
    ['platform-destructured', /process\.platform/],
    ['arch', /process\.arch/],
    ['process-default-import', /process\.platform/],
    ['process-namespace-import', /process\.arch/],
    ['process-alias', /process\.platform/],
    ['process-default-destructured', /process\.platform/],
    ['versions', /process\.versions/],
    ['cwd', /process\.cwd/],
    ['os-hostname', /os\.hostname/],
    ['os-named', /os\.cpus/],
    ['os-namespace', /os\.platform/],
    ['os-alias', /os used as a value/],
    ['navigator', /navigator/],
    ['tz-offset', /getTimezoneOffset/],
    ['resolved-options', /resolvedOptions/],
    ['to-locale', /toLocaleString/],
    ['sql-timezone', /current_setting\('TimeZone/],
    ['sql-timezone-spaced', /current_setting/i],
    ['sql-version', /version\(\)/],
    ['sql-pg-settings', /pg_settings/],
    ['sql-server-version', /current_setting\('server_version_num/],
  ]
  it('HOST PARITY: every host-keying channel in a spec is reported on its own line', async () => {
    const problems = (await run('host-keying')).problems
    for (const [spec, what] of HOST_KEYING) {
      const mine = problems.filter((p) => p.startsWith(`scripts/sql-arms/${spec}.mjs:`))
      expect(mine.length, `${spec} was not detected`).toBeGreaterThan(0)
      expect(mine.join('\n'), spec).toMatch(what)
      expect(mine.join('\n'), spec).toMatch(/host-dependent/)
    }
    // …and nothing else in that fixture is flagged (no spec is reported for a channel it does not use).
    expect(new Set(problems.map((p) => p.split(':')[0])).size).toBe(HOST_KEYING.length)
  })
  it('HOST PARITY: os.tmpdir() stays allowed; a similar-looking SQL name is not a host probe (GREEN)', async () => {
    expect((await run('host-parity-ok')).problems).toEqual([])
  })

  it('a listed CLI-guarded read is excused — and only that one', async () => {
    expect((await run('cli-read')).problems).toEqual([])
    expect(await text('cli-read-unlisted')).toMatch(/ran while the specs were imported/)
    const unguarded = await text('cli-read-unguarded')
    expect(unguarded).toMatch(/ran while the specs were imported/)
    expect(unguarded).toMatch(/KNOWN_SPEC_CLI_READS entry readFileSync\(file\) .* matches 0 call sites/)
    for (const dir of ['cli-read-or-condition', 'cli-read-local-fn', 'cli-read-destructured', 'cli-read-process-shadow']) {
      const t = await text(dir)
      expect(t, dir).toMatch(/ran while the specs were imported/)
      expect(t, dir).toMatch(/KNOWN_SPEC_CLI_READS entry readFileSync\(file\) .* matches 0 call sites/)
    }
    expect(await text('cli-read-stale')).toMatch(/KNOWN_SPEC_CLI_READS entry readFileSync\(path\) .* matches 0 call sites/)
  })

  it('refuses to check the same root twice (the module cache would hide the reads)', async () => {
    await run('named-import-read')
    await expect(check({ root: path.join(FIXTURES, 'named-import-read'), isCovered, runnerEntry: null })).rejects.toThrow(/already checked/)
  })
})
