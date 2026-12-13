// Guard for docs/superpowers/specs/2026-10-08-ci-managed-runners-design.md §5.3.
// Every rule has a failing case AND a passing case (memory: vacuous-assertions trap).
import { describe, it, expect } from 'vitest'
import { runnerPolicyFindings } from '../lib/runner-policy.mjs'
import { RUNNER_GROUPS, REQUIRED_HOSTED, routedExpression, hostedLabel } from '../lib/runner-groups.mjs'

const routedJob = (group: string, extra = '') => `
    name: Routed
    runs-on: ${routedExpression(group)}
    permissions:
      contents: read
      issues: write
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - run: echo ok${extra}`

const hostedJob = (label = 'ubuntu-latest', body = '      - run: echo hi') => `
    runs-on: ${label}
    steps:
${body}`

/** A minimal but COMPLETE repo: every routed job and every required-hosted job present and correct. */
function cleanRepo(): Map<string, string> {
  const files = new Map<string, Record<string, string>>()
  for (const [group, g] of Object.entries(RUNNER_GROUPS)) {
    for (const { file, job } of g.jobs) {
      files.set(file, { ...(files.get(file) ?? {}), [job]: routedJob(group) })
    }
  }
  for (const { file, job } of REQUIRED_HOSTED) {
    files.set(file, { ...(files.get(file) ?? {}), [job]: hostedJob('ubuntu-latest', '      - run: echo ${{ secrets.X }}') })
  }
  const out = new Map<string, string>()
  for (const [file, jobs] of files) {
    const on = file === 'tap-target-measure.yml' ? 'workflow_call: {}' : 'pull_request: {}'
    out.set(file, `on:\n  ${on}\njobs:\n` + Object.entries(jobs).map(([id, body]) => `  ${id}:${body}`).join('\n') + '\n')
  }
  return out
}

const withFile = (repo: Map<string, string>, file: string, text: string) => new Map(repo).set(file, text)
const replaceIn = (repo: Map<string, string>, file: string, from: string, to: string) => {
  const t = repo.get(file)!
  expect(t.includes(from), `fixture lost "${from}"`).toBe(true)
  return withFile(repo, file, t.replace(from, to))
}

describe('runner policy — clean repo', () => {
  it('reports nothing for the complete, correct layout', () => {
    expect(runnerPolicyFindings(cleanRepo())).toEqual([])
  })
})

describe('rule 1 — exact routed expression', () => {
  it('flags a near-miss expression (no fallback)', () => {
    const repo = replaceIn(cleanRepo(), 'checks.yml', "|| 'ubuntu-latest' ", '')
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/checks\.yml.*unit.*exact form/)
  })
  it('flags an unknown group variable', () => {
    const repo = replaceIn(cleanRepo(), 'checks.yml', 'CI_RUNNER_CHECKS', 'CI_RUNNER_FAST')
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/unknown group|exact form/)
  })
  it('flags a job routed through the WRONG group', () => {
    const repo = replaceIn(cleanRepo(), 'checks.yml', 'CI_RUNNER_CHECKS', 'CI_RUNNER_LIGHT')
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/checks\.yml.*unit.*CHECKS/)
  })
})

describe('rule 2 — moved-job ceiling', () => {
  it('flags missing job-level permissions', () => {
    const repo = replaceIn(cleanRepo(), 'checks.yml', '    permissions:\n      contents: read\n      issues: write\n', '')
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/permissions/)
  })
  it('flags a permission beyond the ceiling', () => {
    const repo = replaceIn(cleanRepo(), 'checks.yml', 'issues: write', 'pull-requests: write')
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/pull-requests/)
  })
  it('accepts pull-requests: read (the docs-only decide step reads the PR file list)', () => {
    const repo = replaceIn(cleanRepo(), 'checks.yml', 'issues: write', 'issues: write\n      pull-requests: read')
    expect(runnerPolicyFindings(repo)).toEqual([])
  })
  it('flags pull-requests: write alongside the allowed permissions', () => {
    const repo = replaceIn(cleanRepo(), 'checks.yml', 'issues: write', 'issues: write\n      pull-requests: write')
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/pull-requests: write/)
  })
  it('flags write-all shorthand', () => {
    const repo = replaceIn(cleanRepo(), 'checks.yml', '    permissions:\n      contents: read\n      issues: write\n', '    permissions: write-all\n')
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/permissions/)
  })
  it('flags a secrets reference', () => {
    const repo = replaceIn(cleanRepo(), 'checks.yml', 'echo ok', 'echo ${{ secrets.SUPABASE_DB_URL }}')
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/secrets/)
  })
  it('flags id-token', () => {
    const repo = replaceIn(cleanRepo(), 'checks.yml', 'issues: write', 'issues: write\n      id-token: write')
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/id-token/)
  })
  it('flags persisted checkout credentials', () => {
    const repo = replaceIn(cleanRepo(), 'checks.yml', 'persist-credentials: false', 'persist-credentials: true')
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/persist-credentials/)
  })
  it('flags a checkout with no persist-credentials setting (defaults to true)', () => {
    const repo = replaceIn(cleanRepo(), 'checks.yml', '        with:\n          persist-credentials: false\n', '')
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/persist-credentials/)
  })
  it('flags a SECOND checkout step that omits persist-credentials (every checkout is judged)', () => {
    const repo = replaceIn(cleanRepo(), 'checks.yml', '      - run: echo ok', '      - uses: actions/checkout@v4\n        with:\n          ref: main\n      - run: echo ok')
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/persist-credentials/)
  })
  it('flags a routed job in a pull_request_target workflow', () => {
    const repo = replaceIn(cleanRepo(), 'checks.yml', 'pull_request: {}', 'pull_request_target: {}')
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/pull_request_target/)
  })
})

describe('Review Focus 5 — reusable workflow trust comes from the caller', () => {
  const caller = (on: string, extra = '') =>
    `on:\n  ${on}\njobs:\n  measure:\n    uses: ./.github/workflows/tap-target-measure.yml\n    permissions:\n      contents: read\n      issues: write\n${extra}`
  it('accepts a pull_request caller', () => {
    expect(runnerPolicyFindings(withFile(cleanRepo(), 'tap-target-smoke-auto.yml', caller('pull_request: {}')))).toEqual([])
  })
  it('flags a pull_request_target caller of a routed reusable workflow', () => {
    const f = runnerPolicyFindings(withFile(cleanRepo(), 'evil.yml', caller('pull_request_target: {}')))
    expect(f.join('\n')).toMatch(/evil\.yml.*pull_request_target.*tap-target-measure/)
  })
  it('flags secrets: inherit into a routed reusable workflow', () => {
    const f = runnerPolicyFindings(withFile(cleanRepo(), 'evil.yml', caller('pull_request: {}', '    secrets: inherit\n')))
    expect(f.join('\n')).toMatch(/secrets: inherit/)
  })
  // Codex review 2026-10-09: trust must propagate through a CHAIN of reusable workflows.
  const wrapper = 'on:\n  workflow_call: {}\njobs:\n  inner:\n    uses: ./.github/workflows/tap-target-measure.yml\n    permissions:\n      contents: read\n      issues: write\n'
  const callsWrapper = (on: string, extra = '') =>
    `on:\n  ${on}\njobs:\n  outer:\n    uses: ./.github/workflows/wrapper.yml\n    permissions:\n      contents: read\n      issues: write\n${extra}`
  it('accepts a pull_request caller of a wrapper around a routed reusable workflow', () => {
    const repo = withFile(withFile(cleanRepo(), 'wrapper.yml', wrapper), 'outer.yml', callsWrapper('pull_request: {}'))
    expect(runnerPolicyFindings(repo)).toEqual([])
  })
  it('flags a pull_request_target caller two hops away (caller → wrapper → routed)', () => {
    const repo = withFile(withFile(cleanRepo(), 'wrapper.yml', wrapper), 'evil.yml', callsWrapper('pull_request_target: {}'))
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/evil\.yml.*pull_request_target.*wrapper\.yml/)
  })
  it('flags secrets: inherit two hops away', () => {
    const repo = withFile(withFile(cleanRepo(), 'wrapper.yml', wrapper), 'evil.yml', callsWrapper('pull_request: {}', '    secrets: inherit\n'))
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/evil\.yml.*secrets: inherit/)
  })
  it('flags an explicit secret passed into a routed reusable workflow', () => {
    const f = runnerPolicyFindings(withFile(cleanRepo(), 'evil.yml', caller('pull_request: {}', '    secrets:\n      TOKEN: ${{ secrets.TOKEN }}\n')))
    expect(f.join('\n')).toMatch(/evil\.yml.*secret/)
  })
})

describe('workflow-level env reaches routed jobs (Codex review 2026-10-09)', () => {
  it('flags a secret in the workflow-level env of a file with a routed job', () => {
    const repo = replaceIn(cleanRepo(), 'checks.yml', 'jobs:\n', 'env:\n  TOKEN: ${{ secrets.TOKEN }}\njobs:\n')
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/checks\.yml.*secrets/)
  })
  it.each(['${{ secrets[\'TOKEN\'] }}', '${{ toJSON(secrets) }}', '${{ secrets.TOKEN }}', '${{ format(\'{0}\', secrets.TOKEN) }}', '${{ SECRETS.TOKEN }}', '${{ format(\'{0}}\', toJSON(secrets)) }}'])('flags %s in the workflow-level env (any form of the secrets context)', (expr) => {
    const repo = replaceIn(cleanRepo(), 'checks.yml', 'jobs:\n', `env:\n  TOKEN: "${expr}"\njobs:\n`)
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/checks\.yml.*secrets/)
  })
  it('flags an indexed secret inside a routed job', () => {
    const repo = replaceIn(cleanRepo(), 'checks.yml', 'echo ok', "echo ${{ secrets['TOKEN'] }}")
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/secrets/)
  })
  it('accepts a secret-free workflow-level env', () => {
    const repo = replaceIn(cleanRepo(), 'checks.yml', 'jobs:\n', 'env:\n  TZ: UTC\njobs:\n')
    expect(runnerPolicyFindings(repo)).toEqual([])
  })
})

describe('rule 3 — literal labels are GitHub-hosted only (Review Focus 1)', () => {
  const one = (runsOn: string) => withFile(cleanRepo(), 'extra.yml', `on:\n  push: {}\njobs:\n  x:\n    runs-on: ${runsOn}\n    steps:\n      - run: echo\n`)
  it.each(['ubuntu-latest', 'ubuntu-24.04', 'macos-15', 'windows-latest', '[ubuntu-latest]'])('accepts %s', (label) => {
    expect(runnerPolicyFindings(one(label))).toEqual([])
  })
  it.each(['ubicloud-standard-2', 'self-hosted', '[self-hosted, linux]', '{ group: big }', '${{ matrix.os }}'])('flags %s', (label) => {
    expect(runnerPolicyFindings(one(label)).join('\n')).toMatch(/extra\.yml.*x.*runs-on/)
  })
  it('flags a job with no runs-on and no uses', () => {
    const repo = withFile(cleanRepo(), 'extra.yml', 'on:\n  push: {}\njobs:\n  x:\n    steps:\n      - run: echo\n')
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/extra\.yml.*x.*runs-on/)
  })
})

describe('hosted fallback per group (Ubuntu 26.04 broke Playwright, 2026-11-09)', () => {
  it('pins BROWSER to ubuntu-24.04 and leaves the other groups on ubuntu-latest', () => {
    expect(hostedLabel('BROWSER')).toBe('ubuntu-24.04')
    expect(routedExpression('BROWSER')).toBe("${{ vars.CI_RUNNER_BROWSER || 'ubuntu-24.04' }}")
    for (const g of ['CHECKS', 'LIGHT', 'DB']) expect(hostedLabel(g)).toBe('ubuntu-latest')
  })
  it("flags a BROWSER job that went back to the old 'ubuntu-latest' fallback", () => {
    const repo = replaceIn(cleanRepo(), 'e2e.yml', routedExpression('BROWSER'), "${{ vars.CI_RUNNER_BROWSER || 'ubuntu-latest' }}")
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/e2e\.yml job 'e2e-shard': runs-on must be the exact form/)
  })
})

describe('rule 5 — Playwright browsers never install on ubuntu-latest', () => {
  const pw = '      - run: npx playwright install --with-deps chromium'
  const plain = (label: string) => withFile(cleanRepo(), 'pw.yml', `on:\n  pull_request: {}\njobs:\n  pw:${hostedJob(label, pw)}\n`)
  it('flags a literal ubuntu-latest job that installs Playwright', () => {
    expect(runnerPolicyFindings(plain('ubuntu-latest')).join('\n')).toMatch(/pw\.yml job 'pw': installs Playwright browsers on ubuntu-latest/)
  })
  it.each(['ubuntu-26.04', 'ubuntu-26.04-arm'])('flags a literal %s job that installs Playwright', (label) => {
    expect(runnerPolicyFindings(plain(label)).join('\n')).toMatch(new RegExp(`pw\\.yml job 'pw': installs Playwright browsers on ${label.replace(/\./g, '\\.')}`))
  })
  it('flags ubuntu-latest inside a label list', () => {
    expect(runnerPolicyFindings(plain('[ubuntu-latest]')).join('\n')).toMatch(/pw\.yml job 'pw': installs Playwright/)
  })
  it('flags a routed job whose group falls back to ubuntu-latest', () => {
    const repo = withFile(cleanRepo(), 'pw.yml', `on:\n  pull_request: {}\njobs:\n  pw:${routedJob('LIGHT', '\n      - run: npx playwright install chromium')}\n`)
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/pw\.yml job 'pw': installs Playwright browsers on ubuntu-latest/)
  })
  it.each(['ubuntu-24.04', 'macos-15'])('accepts a Playwright install on %s', (label) => {
    expect(runnerPolicyFindings(plain(label))).toEqual([])
  })
  it('accepts a routed BROWSER job (its fallback is pinned)', () => {
    const repo = withFile(cleanRepo(), 'pw.yml', `on:\n  pull_request: {}\njobs:\n  pw:${routedJob('BROWSER', '\n      - run: npx playwright install chromium')}\n`)
    expect(runnerPolicyFindings(repo).filter((f) => f.includes('Playwright'))).toEqual([])
  })
  it('accepts an ubuntu-latest job that does not install Playwright', () => {
    expect(runnerPolicyFindings(withFile(cleanRepo(), 'pw.yml', `on:\n  pull_request: {}\njobs:\n  pw:${hostedJob('ubuntu-latest', '      - run: npx playwright test')}\n`))).toEqual([])
  })
})

describe('rule 4 — census (the scan is not blind)', () => {
  it('flags a routed job that disappeared', () => {
    const repo = cleanRepo()
    repo.delete('static-guards.yml')
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/static-guards\.yml.*guards.*missing/)
  })
  it('flags a routed job left on a literal label', () => {
    const repo = replaceIn(cleanRepo(), 'e2e.yml', routedExpression('BROWSER'), 'ubuntu-latest')
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/e2e\.yml.*e2e.*not routed/)
  })
  it('flags a routed job that no RUNNER_GROUPS list names (ci:runner --requeue would skip it)', () => {
    const repo = replaceIn(cleanRepo(), 'checks.yml', '\njobs:\n', `\njobs:\n  extra:${routedJob('LIGHT')}\n`)
    const findings = runnerPolicyFindings(repo)
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatch(/checks\.yml job 'extra'.*LIGHT.*not listed.*RUNNER_GROUPS\.LIGHT/)
  })
  it('flags a required-hosted job that was routed', () => {
    const repo = replaceIn(cleanRepo(), 'claude.yml', 'runs-on: ubuntu-latest', `runs-on: ${routedExpression('LIGHT')}`)
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/claude\.yml.*claude.*must stay/)
  })
  it('flags a required-hosted job that disappeared', () => {
    const repo = cleanRepo()
    repo.delete('definer-drift.yml')
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/definer-drift\.yml.*missing/)
  })
})

describe('fail closed', () => {
  it('flags unparseable YAML instead of skipping it', () => {
    const repo = withFile(cleanRepo(), 'broken.yml', 'on: [\njobs: {')
    expect(runnerPolicyFindings(repo).join('\n')).toMatch(/broken\.yml.*parse/)
  })
})
