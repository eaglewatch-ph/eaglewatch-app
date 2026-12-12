import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { CACHE_SHARED_INPUTS } from '../lib/sql-arms-cache.mjs'
import { SQL_ARMS_DEP_GLOBS, needsSqlArms } from '../lib/sql-arms-deps.mjs'
import { EXPECTED_CHECKS, expectedFor, isDocsOnly, matchesPath } from '../lib/expected-checks.mjs'
import { parseTriggerPaths, stripYamlNoise } from '../lib/expected-checks-matchers.mjs'

// Local verify skips `sql-arms` when no file in SQL_ARMS_DEP_GLOBS changed (scripts/lib/sql-arms-deps.mjs). That is only
// safe while CI runs the arms on EVERY one of those paths: a dependency that CI's path filter does not cover is a change
// that is skipped locally AND never run remotely. This pins the three lists together, plus the weekly backstop and the
// way the arms job calls the runner.

const WORKFLOW = '.github/workflows/migration-replay.yml'
const WORKFLOW_PATH = WORKFLOW
const body = readFileSync(WORKFLOW, 'utf8')
const code = stripYamlNoise(body)

const parsed = parseTriggerPaths(body)
const workflowPaths: string[] = (parsed as { triggers?: { pull_request?: string[] } }).triggers?.pull_request ?? []
const registered = (name: string): string[] =>
  EXPECTED_CHECKS.find((c: { name: string }) => c.name === name)?.paths ?? []

/** A CI path pattern covers a dependency: a literal dep matches it (CI may use `dir/**` or `dir/*.ext`); a `dir/**` dep
 *  needs a `dir/**` pattern at or above it — a literal or `*.ext` pattern never covers a whole directory. */
function covers(pattern: string, dep: string): boolean {
  if (dep.endsWith('/**')) return pattern.endsWith('/**') && dep.startsWith(pattern.slice(0, -2))
  return matchesPath(pattern, dep)
}
/** Dependency globs that no pattern in `paths` covers. */
function missingFrom(globs: readonly string[], paths: readonly string[]): string[] {
  return globs.filter((g) => !paths.some((p) => covers(p, g)))
}

describe('every sql-arms dependency is covered by CI', () => {
  it('parses the workflow trigger paths', () => {
    expect(parsed.ok).toBe(true)
    expect(workflowPaths.length).toBeGreaterThan(10)
  })

  it('is listed in migration-replay.yml on.pull_request.paths', () => {
    expect(missingFrom(SQL_ARMS_DEP_GLOBS, workflowPaths)).toEqual([])
  })

  it.each(['Replay from zero', 'SQL arms'])('is listed in the %s registration', (name) => {
    const paths = registered(name)
    expect(paths.length).toBeGreaterThan(10)
    expect(missingFrom(SQL_ARMS_DEP_GLOBS, paths)).toEqual([])
  })

  it('obliges both jobs for a PR that changes only one dependency', () => {
    for (const glob of SQL_ARMS_DEP_GLOBS) {
      const file = glob.endsWith('/**') ? `${glob.slice(0, -2)}some-file.x` : glob
      const owed = expectedFor([file]).map((c: { name: string }) => c.name)
      expect(owed, file).toEqual(expect.arrayContaining(['Replay from zero', 'SQL arms']))
    }
  })

  it('every cache-machinery file is a dependency', () => {
    expect(CACHE_SHARED_INPUTS.filter((p: string) => !needsSqlArms([p]))).toEqual([])
    expect(missingFrom(CACHE_SHARED_INPUTS, workflowPaths)).toEqual([])
  })

  it('negative control: dropping one entry is reported', () => {
    const dropped = SQL_ARMS_DEP_GLOBS.filter((p) => p !== 'lib/movements/status-transitions.ts')
    expect(dropped.length).toBe(SQL_ARMS_DEP_GLOBS.length - 1)
    expect(missingFrom(SQL_ARMS_DEP_GLOBS, dropped)).toEqual(['lib/movements/status-transitions.ts'])
    expect(missingFrom(SQL_ARMS_DEP_GLOBS, [])).toEqual([...SQL_ARMS_DEP_GLOBS])
  })

  it('negative control: a narrower CI pattern does not cover a wider dependency', () => {
    expect(missingFrom(['scripts/sql-arms/**'], ['scripts/sql-arms/*.mjs', 'scripts/sql-arms/a.mjs'])).toEqual(['scripts/sql-arms/**'])
    expect(missingFrom(['scripts/sql-arms/**'], ['scripts/**'])).toEqual([])
    expect(missingFrom(['docs/runbooks/x.sql'], ['docs/runbooks/*.sql'])).toEqual([])
    expect(missingFrom(['docs/runbooks/sub/x.sql'], ['docs/runbooks/*.sql'])).toEqual(['docs/runbooks/sub/x.sql'])
  })
})

describe('a SQL-arm test input under docs/ is not "docs-only"', () => {
  const rollback = 'docs/superpowers/specs/2026-10-02-store-group-names-rollback.sql'

  it('the rollback script is a dependency, so a PR of only that file owes the SQL checks and the suite', () => {
    expect(SQL_ARMS_DEP_GLOBS).toContain(rollback)
    expect(isDocsOnly([rollback])).toBe(false)
    const owed = expectedFor([rollback]).map((c: { name: string }) => c.name)
    expect(owed).toEqual(expect.arrayContaining(['Replay from zero', 'SQL arms']))
  })
})

describe('the replay has no push-to-main run (removed 2026-11-11: the merge queue replays the tree that lands)', () => {
  const triggers = (parsed as { triggers?: { push?: string[]; pull_request?: string[] } }).triggers ?? {}

  it('has no push trigger, and still has the pull_request path filter and the weekly schedule', () => {
    expect(code).not.toMatch(/^ {2}push:/m)
    expect(triggers.push).toBeUndefined()
    expect(triggers.pull_request?.length).toBeGreaterThan(10)
    expect(code).toMatch(/^ {2}schedule:\s*\n\s+- cron: '45 3 \* \* 1'\s*$/m)
  })

  it('only a pull_request run cancels its predecessor: a dispatch must not kill the weekly backstop', () => {
    expect(code).toMatch(/^ {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}\s*$/m)
  })
})

describe('the arms job and the weekly backstop', () => {
  it('runs the runner directly, not through npm', () => {
    expect(code).toMatch(/^\s*run:\s*node scripts\/verify-sql-arms\.mjs --all --shard \$\{\{ matrix\.shard \}\}\/8\s*$/m)
    expect(code).not.toMatch(/npm run verify:sql-arms/)
  })

  // The frozen-proof skip (scripts/lib/sql-arms-frozen.mjs): pull_request events skip frozen proofs whose inputs are unchanged,
  // behind a repo-variable revocation switch; everything else runs plain --all. Pinned here because a drift in either direction
  // is silent: skip-frozen on the schedule would hide exactly the drift the backstop exists for, and a missing fetch-depth makes
  // `HEAD^1` unresolvable (the runner then fails closed and runs everything, so the saving would vanish without a red).
  // Since the 2026-10-14 shard split the runner steps live in the matrix job `sql-arms-shard`; `sql-arms` is the
  // aggregate that only reads the shards' result (pinned in sql-arms-shard.test.ts).
  describe('the frozen-proof skip', () => {
    const job = body.match(/^ {2}sql-arms-shard:\n(?:(?: {4}.*)?\n)+/m)?.[0] ?? ''
    const jobCode = stripYamlNoise(job)
    const steps = jobCode.split(/^ {6}- /m).slice(1)
    const stepRunning = (re: RegExp) => steps.filter((s) => re.test(s))

    it('finds the sql-arms shard job and its steps', () => {
      expect(job).toContain('name: SQL arms (shard ${{ matrix.shard }}/8)')
      expect(steps.length).toBeGreaterThanOrEqual(4)
    })

    it('checks out two commits, so HEAD^1 (the base of the PR merge commit) resolves', () => {
      const checkout = stepRunning(/uses: actions\/checkout@/)
      expect(checkout.length).toBe(1)
      expect(checkout[0]).toMatch(/^\s+fetch-depth: 2\s*$/m)
    })

    it('pull_request runs --skip-frozen --base HEAD^1, behind the SQLARMS_SKIP_FROZEN switch', () => {
      const skipping = stepRunning(/verify-sql-arms\.mjs --all --shard [^\n]* --skip-frozen/)
      expect(skipping.length).toBe(1)
      expect(skipping[0]).toMatch(/^\s+run: node scripts\/verify-sql-arms\.mjs --all --shard \$\{\{ matrix\.shard \}\}\/8 --skip-frozen --base HEAD\^1\s*$/m)
      expect(skipping[0]).toContain("if: github.event_name == 'pull_request' && vars.SQLARMS_SKIP_FROZEN != 'off'")
    })

    it('schedule, workflow_dispatch, workflow_call and the off switch run plain --all, and exactly one of the two steps runs', () => {
      const plain = stepRunning(/^\s+run: node scripts\/verify-sql-arms\.mjs --all --shard \$\{\{ matrix\.shard \}\}\/8\s*$/m)
      expect(plain.length).toBe(1)
      // the exact complement of the skipping step's condition (both then yield to a pass-lookup hit, below)
      expect(plain[0]).toContain("if: (github.event_name != 'pull_request' || vars.SQLARMS_SKIP_FROZEN == 'off') && steps.pass.outputs.hit != 'true'")
    })

    // The pass lookup (scripts/sql-arms-ci-pass-key.mjs): a PR shard already green on byte-identical inputs is skipped. A drift
    // here is silent in the bad direction — a lookup outside pull_request would skip the backstop, and an Actions-cache entry
    // as the proof would be forgeable by any code the PR runs — so every condition is pinned.
    describe('the pass lookup', () => {
      const named = (n: string) => steps.filter((s) => s.startsWith(`name: ${n}\n`))

      const lookupJob = body.match(/^ {2}sql-arms-pass:\n(?:(?: {4}.*)?\n)+/m)?.[0] ?? ''
      const lookupCode = stripYamlNoise(lookupJob)

      it('the lookup is its own HOSTED job, pull_request only (non-draft), behind the SQLARMS_PASS_LOOKUP switch', () => {
        expect(lookupCode).toContain('name: SQL arms pass lookup')
        expect(lookupCode).toMatch(/^ {4}if: github\.event_name == 'pull_request' && !github\.event\.pull_request\.draft && vars\.SQLARMS_PASS_LOOKUP != 'off'\s*$/m)
        expect(lookupCode).toMatch(/^ {4}runs-on: ubuntu-latest\s*$/m) // the token stays off managed runners (permission ceiling)
        expect(lookupCode).toMatch(/^\s+run: node scripts\/sql-arms-ci-pass-key\.mjs --find >> "\$GITHUB_OUTPUT"\s*$/m)
        expect(lookupCode).toContain('GH_TOKEN: ${{ github.token }}')
        expect(lookupCode).toMatch(/^\s+SHARDS: 8\s*$/m)
        expect(lookupCode).toContain("RUNNER: ${{ vars.CI_RUNNER_DB || 'ubuntu-latest' }}")
        // the revocation switch for frozen skips also demands a full-run proof (it is outside the digest)
        expect(lookupCode).toContain("FULL_ONLY: ${{ vars.SQLARMS_SKIP_FROZEN == 'off' }}")
        for (const o of ['digest', 'hit_1', 'hit_2', 'hit_3', 'hit_4', 'hit_5', 'hit_6', 'hit_7', 'hit_8']) expect(lookupCode).toContain(`${o}: \${{ steps.find.outputs.${o} }}`)
      })

      it('only the lookup job reads actions; the shard job keeps the ceiling and never uses the Actions cache', () => {
        expect(lookupCode).toMatch(/^ {6}actions: read\s*$/m)
        expect(jobCode).not.toMatch(/actions: (read|write)/)
        expect(body).not.toMatch(/actions\/cache/)
      })

      it('the shard needs the lookup but still runs when it was skipped or failed', () => {
        expect(jobCode).toMatch(/^ {4}needs: sql-arms-pass\s*$/m)
        expect(jobCode).toMatch(/^ {4}if: \$\{\{ !cancelled\(\) && \(github\.event_name != 'pull_request' \|\| !github\.event\.pull_request\.draft\) \}\}\s*$/m)
      })

      it('the shard prints its digest first, and skips only on a hit for ITS shard with an EQUAL digest', () => {
        const key = named('SQL arms pass key')
        expect(key.length).toBe(1)
        expect(key[0]).not.toMatch(/^\s*if:/m) // every event: the line is the proof a later lookup reads
        expect(key[0]).toMatch(/^\s+run: node scripts\/sql-arms-ci-pass-key\.mjs --print >> "\$GITHUB_OUTPUT"\s*$/m)
        // first step after checkout and setup-node: nothing the PR controls has printed yet
        expect(steps.indexOf(key[0])).toBe(2)
        const verdict = named('SQL arms pass verdict')
        expect(verdict.length).toBe(1)
        expect(verdict[0]).toMatch(/^\s+id: pass\s*$/m)
        expect(verdict[0]).toContain("LOOKUP_HIT: ${{ needs.sql-arms-pass.outputs[format('hit_{0}', matrix.shard)] }}")
        expect(verdict[0]).toContain('LOOKUP_DIGEST: ${{ needs.sql-arms-pass.outputs.digest }}')
        expect(verdict[0]).toContain('OWN_DIGEST: ${{ steps.key.outputs.digest }}')
        // the raw job text: stripYamlNoise blanks quoted strings
        expect(job).toContain('[ "$LOOKUP_HIT" = true ] && [ -n "$OWN_DIGEST" ] && [ "$LOOKUP_DIGEST" = "$OWN_DIGEST" ]')
        for (const [i, s] of steps.entries()) if (s.includes('verify-sql-arms.mjs')) expect(i).toBeGreaterThan(steps.indexOf(verdict[0]))
      })

      it('both runner steps yield to a hit, and the skip says so', () => {
        for (const re of [/--skip-frozen --base HEAD\^1\s*$/m, /\/8\s*$/m]) {
          const s = stepRunning(new RegExp(`run: node scripts/verify-sql-arms\\.mjs[^\\n]*${re.source}`, 'm'))
          expect(s.length).toBe(1)
          expect(s[0]).toContain("&& steps.pass.outputs.hit != 'true'")
        }
        expect(named('Skipped — this shard already passed on identical inputs')[0]).toContain("if: steps.pass.outputs.hit == 'true'")
      })

      it("the lookup's runner-step pattern matches both runner step names, and its trust files are the job's own", async () => {
        const { TRUST_FILES, WORKFLOW } = await import('../sql-arms-ci-pass-key.mjs')
        expect(WORKFLOW).toBe(WORKFLOW_PATH)
        expect(TRUST_FILES).toEqual([WORKFLOW_PATH, 'scripts/sql-arms-ci-pass-key.mjs', 'scripts/lib/sql-arms-deps.mjs'])
        const runnerNames = steps.filter((s) => s.includes('verify-sql-arms.mjs')).map((s) => s.match(/^name: (.*)$/m)?.[1] ?? '')
        expect(runnerNames.length).toBe(2)
        for (const n of runnerNames) expect(n).toMatch(/^SQL arms \(this shard's specs, /)
      })
    })

    it('every runner invocation in the job is one of those two, and --skip-frozen never appears without --base', () => {
      const calls = jobCode.match(/verify-sql-arms\.mjs[^\n]*/g) ?? []
      expect(calls.sort()).toEqual([
        'verify-sql-arms.mjs --all --shard ${{ matrix.shard }}/8',
        'verify-sql-arms.mjs --all --shard ${{ matrix.shard }}/8 --skip-frozen --base HEAD^1',
      ])
      expect(jobCode).not.toMatch(/\$\{\{\s*github\.(head_ref|event\.pull_request\.(title|body|head))/) // no untrusted input
    })

    it('timeout covers the measured full run (34m50s on #1491)', () => {
      expect(jobCode).toMatch(/^ {4}timeout-minutes: 45\s*$/m)
    })
  })

  it('has a weekly schedule trigger and both jobs admit non-PR events', () => {
    expect(code).toMatch(/^ {2}schedule:\s*$/m)
    expect(code).toMatch(/^ {4}- cron: '\d+ \d+ \* \* \d'\s*$/m)
    // single-line `if:` = the replay job, the SQL arms shard job and its aggregate; the folded (`if: >-`) ones belong to the tripwire/clear jobs below.
    // The pass lookup (pull_request only by design: it only decides a PR skip) is the one PR-only job, pinned in 'the pass lookup'.
    const ifs = (code.match(/^ {4}if: (?!>-).*$/gm) ?? []).filter((l) => !l.includes('vars.SQLARMS_PASS_LOOKUP'))
    expect(ifs.length).toBe(3)
    for (const line of ifs) expect(line).toContain("github.event_name != 'pull_request'")
  })

  it('files a broken-main issue when either job fails on main, and clears it only when both are green on main', () => {
    const block = (job: string) => body.match(new RegExp(`^ {2}${job}:\\n(?:(?: {4}.*)?\\n)+`, 'm'))?.[0] ?? ''
    const tripwire = block('tripwire')
    const clear = block('clear')
    for (const b of [tripwire, clear]) {
      expect(b).toMatch(/needs: \[replay, sql-arms\]/)
      expect(b).toContain("github.event_name != 'pull_request' && github.ref == 'refs/heads/main'")
      expect(b).toContain('issues: write')
    }
    expect(tripwire).toContain("needs.replay.result == 'failure' || needs.sql-arms.result == 'failure'")
    expect(tripwire).toContain('label: broken-main:migration-replay')
    // keyed on "not a PR, on main" (no schedule-only test), so a failed dispatch on main files the issue too
    expect(tripwire).not.toContain("github.event_name == 'schedule'")
    expect(tripwire).toContain('weekly backstop run')
    expect(tripwire).not.toContain('push')
    expect(clear).toContain("needs.replay.result == 'success' && needs.sql-arms.result == 'success'")
    expect(clear).toContain('label: broken-main:migration-replay')
  })
})
