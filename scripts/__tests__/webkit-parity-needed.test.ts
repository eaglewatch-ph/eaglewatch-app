// The skip-vs-expected-checks contract for the WebKit date+time parity check (2026-10-09).
//
// The macOS run is expensive, so a lockfile-only PR that leaves Playwright alone skips it — but the REGISTERED check
// name must still report on every PR that triggers the workflow, because a skipped job reports `skipping` and the merge
// gate refuses that for an obliged check. These tests pin both halves: the registry still obliges the check, the decide
// rule answers run=false only when it is provably safe, and the reporter job (the one carrying the registered name)
// passes exactly then.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EXPECTED_CHECKS, expectedFor } from '../lib/expected-checks.mjs'
import {
  LOCKFILE,
  PLAYWRIGHT_LOCK_KEYS,
  WEBKIT_CHECK_NAME,
  parityPaths,
  playwrightVersions,
  webkitParityNeeded,
  webkitParityVerdict,
} from '../lib/webkit-parity-needed.mjs'
import { parseYaml } from '../pipeline/lib/yaml.mjs'

type Job = { name?: string; if?: string; needs?: string | string[]; steps?: { uses?: string; with?: Record<string, unknown> }[] }
const wf = parseYaml(readFileSync('.github/workflows/datetime-webkit.yml', 'utf8')) as {
  on: { pull_request: { paths: string[] } }
  jobs: Record<string, Job>
}

const lock = (v: Partial<Record<'playwright' | 'playwright-core' | '@playwright/test', string>> = {}, extra: Record<string, string> = {}) =>
  JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { name: 'foundation' },
      'node_modules/playwright': { version: v.playwright ?? '1.59.1' },
      'node_modules/playwright-core': { version: v['playwright-core'] ?? '1.59.1' },
      'node_modules/@playwright/test': { version: v['@playwright/test'] ?? '1.59.1' },
      ...Object.fromEntries(Object.entries(extra).map(([k, version]) => [`node_modules/${k}`, { version }])),
    },
  })
const f = (filename: string, previous_filename: string | null = null) => ({ filename, previous_filename })
const decide = (files: ReturnType<typeof f>[], over: Record<string, unknown> = {}) =>
  webkitParityNeeded({
    eventName: 'pull_request',
    files,
    expectCount: files.length,
    baseLockText: lock(),
    headLockText: lock(),
    ...over,
  })

describe('registry: package.json no longer obliges the parity check, the lockfile still does', () => {
  it('(a) a lockfile-only PR with unchanged Playwright: still obliged, decide says skip, the reporter passes', () => {
    expect(expectedFor(['package-lock.json']).map((c: { name: string }) => c.name)).toContain(WEBKIT_CHECK_NAME)
    const answer = decide([f('package-lock.json')], { baseLockText: lock({}, { lodash: '4.17.20' }), headLockText: lock({}, { lodash: '4.17.21' }) })
    expect(answer.run).toBe(false)
    // The macOS job is skipped (result 'skipped'); the registered reporter must still be green.
    expect(webkitParityVerdict({ decideResult: 'success', run: String(answer.run), macosResult: 'skipped' }).ok).toBe(true)
  })

  it('(b) a package.json-only PR does not oblige it (the workflow does not trigger either)', () => {
    expect(expectedFor(['package.json']).map((c: { name: string }) => c.name)).not.toContain(WEBKIT_CHECK_NAME)
    expect(wf.on.pull_request.paths).not.toContain('package.json')
  })

  it('the workflow path list, the registry path list and the rule agree', () => {
    const reg = EXPECTED_CHECKS.find((c: { name: string }) => c.name === WEBKIT_CHECK_NAME) as { paths: string[] }
    expect(reg.paths).toEqual(wf.on.pull_request.paths)
    expect(reg.paths).toContain(LOCKFILE)
    expect(parityPaths()).toEqual(reg.paths.filter((p: string) => p !== LOCKFILE))
    // The decide job runs these two files: changing the skip rule must re-prove itself.
    for (const p of ['scripts/webkit-parity-needed.mjs', 'scripts/lib/webkit-parity-needed.mjs', '.github/workflows/datetime-webkit.yml']) {
      expect(parityPaths()).toContain(p)
    }
  })
})

describe('webkitParityNeeded — only a provably Playwright-neutral lockfile PR skips the macOS run', () => {
  it.each(PLAYWRIGHT_LOCK_KEYS.map((k: string) => [k]))('(c) a version bump of %s in the lockfile runs it', (key: string) => {
    const name = key.replace('node_modules/', '') as 'playwright'
    const answer = decide([f('package-lock.json')], { headLockText: lock({ [name]: '1.60.0' }) })
    expect(answer.run).toBe(true)
    expect(answer.why).toContain(key)
    expect(answer.why).toContain('1.59.1 -> 1.60.0')
  })

  it('(c) a Playwright package appearing or vanishing counts as a change', () => {
    const noTest = JSON.stringify({ packages: { 'node_modules/playwright': { version: '1.59.1' }, 'node_modules/playwright-core': { version: '1.59.1' } } })
    expect(decide([f('package-lock.json')], { headLockText: noTest }).run).toBe(true)
  })

  it.each([
    ['lib/datetime/pht.ts'],
    ['components/datetime/PhtDateTime.tsx'],
    ['scripts/lib/pht-datetime-cases.mjs'],
    ['.github/workflows/datetime-webkit.yml'],
    ['scripts/lib/webkit-parity-needed.mjs'],
    ['scripts/webkit-parity-needed.mjs'],
  ])('(d) %s runs it, even beside an unchanged lockfile', (path) => {
    const answer = decide([f('package-lock.json'), f(path)])
    expect(answer.run).toBe(true)
    expect(answer.why).toContain(path)
  })

  it('(d) a rename OUT of a parity path counts (previous_filename)', () => {
    expect(decide([f('lib/other/pht.ts', 'lib/datetime/pht.ts'), f('package-lock.json')]).run).toBe(true)
  })

  it('(e) every unreadable input runs it', () => {
    expect(decide([f('package-lock.json')], { baseLockText: null }).run).toBe(true)
    expect(decide([f('package-lock.json')], { headLockText: null }).run).toBe(true)
    expect(decide([f('package-lock.json')], { baseLockText: '{not json' }).run).toBe(true)
    expect(decide([f('package-lock.json')], { headLockText: '' }).run).toBe(true)
    expect(decide([f('package-lock.json')], { headLockText: JSON.stringify({ lockfileVersion: 3 }) }).run).toBe(true)
    // a lockfile that lists no Playwright at all is a blind reader, not a repo without Playwright
    expect(decide([f('package-lock.json')], { headLockText: JSON.stringify({ packages: { '': {} } }) }).run).toBe(true)
    expect(decide([f('package-lock.json')], { files: null }).run).toBe(true)
    expect(decide([f('package-lock.json')], { files: [], expectCount: 0 }).run).toBe(true)
  })

  it('(e) a truncated or mismatched file list runs it', () => {
    expect(decide([f('package-lock.json')], { expectCount: 3000 }).run).toBe(true)
    expect(decide([f('package-lock.json')], { expectCount: Number.NaN }).run).toBe(true)
  })

  it('a non-PR event always runs it', () => {
    expect(decide([f('package-lock.json')], { eventName: 'workflow_dispatch' }).run).toBe(true)
    expect(decide([f('package-lock.json')], { eventName: 'push' }).run).toBe(true)
  })

  it('a PR whose files explain no trigger of the workflow runs it (fail closed)', () => {
    expect(decide([f('README.md')]).run).toBe(true)
    expect(decide([f('package.json')]).run).toBe(true)
  })

  it('a renamed lockfile is compared like a changed one', () => {
    expect(decide([f('package-lock.json', 'old-lock.json')]).run).toBe(false)
    expect(decide([f('package-lock.json', 'old-lock.json')], { headLockText: lock({ playwright: '2.0.0' }) }).run).toBe(true)
  })

  it('playwrightVersions reads the three resolved versions, or null', () => {
    expect(playwrightVersions(lock())).toEqual({
      'node_modules/playwright': '1.59.1',
      'node_modules/playwright-core': '1.59.1',
      'node_modules/@playwright/test': '1.59.1',
    })
    expect(playwrightVersions('')).toBeNull()
    expect(playwrightVersions(undefined)).toBeNull()
    expect(playwrightVersions('[]')).toBeNull()
  })

  it('the real lockfile is readable by the rule (a reader gone blind would fail closed forever)', () => {
    const real = readFileSync('package-lock.json', 'utf8')
    const v = playwrightVersions(real)
    expect(v).not.toBeNull()
    expect(Object.values(v as Record<string, string | null>).every((x) => typeof x === 'string')).toBe(true)
    expect(decide([f('package-lock.json')], { baseLockText: real, headLockText: real }).run).toBe(false)
  })
})

describe('webkitParityVerdict — the reporter job (the registered name)', () => {
  it('passes when decide said the macOS run is not needed, whatever the skipped macOS job reports', () => {
    expect(webkitParityVerdict({ decideResult: 'success', run: 'false', macosResult: 'skipped' }).ok).toBe(true)
  })

  it('passes when the macOS run was needed and succeeded', () => {
    expect(webkitParityVerdict({ decideResult: 'success', run: 'true', macosResult: 'success' }).ok).toBe(true)
  })

  it.each(['failure', 'cancelled', 'skipped', ''])('(f) FAILS when the macOS run was needed and ended "%s"', (macosResult) => {
    const v = webkitParityVerdict({ decideResult: 'success', run: 'true', macosResult })
    expect(v.ok).toBe(false)
    expect(v.why).toContain('macOS')
  })

  it('(f) an empty decide output (the step died) counts as needed, not as skip', () => {
    expect(webkitParityVerdict({ decideResult: 'success', run: '', macosResult: 'skipped' }).ok).toBe(false)
    expect(webkitParityVerdict({ decideResult: 'success', run: '', macosResult: 'success' }).ok).toBe(true)
  })

  it.each(['failure', 'cancelled', 'skipped'])('(f) FAILS when decide itself ended "%s" — even with run=false and a green macOS', (decideResult) => {
    expect(webkitParityVerdict({ decideResult, run: 'false', macosResult: 'success' }).ok).toBe(false)
    expect(webkitParityVerdict({ decideResult, run: 'true', macosResult: 'success' }).ok).toBe(false)
  })
})

describe('datetime-webkit.yml — structure (g)', () => {
  const jobs = Object.entries(wf.jobs)
  const reporter = jobs.find(([, j]) => j.name === WEBKIT_CHECK_NAME)
  const macos = jobs.find(([, j]) => j.name === `${WEBKIT_CHECK_NAME} (macOS)`)
  const needsOf = (j: Job) => (Array.isArray(j.needs) ? j.needs : j.needs ? [j.needs] : [])
  // The one skip condition the registered job may carry: not a draft PR.
  const DRAFT = "(github.event_name != 'pull_request' || !github.event.pull_request.draft)"

  it('has exactly one job with the registered name, one macOS job, and a decide job', () => {
    expect(jobs.filter(([, j]) => j.name === WEBKIT_CHECK_NAME)).toHaveLength(1)
    expect(macos).toBeDefined()
    expect(wf.jobs.decide).toBeDefined()
  })

  it('the registered job always runs: always() in its `if`, no skip condition but the draft one, needs the macOS job and decide', () => {
    const [, job] = reporter!
    const cond = String(job.if).replace(/^\$\{\{\s*|\s*\}\}$/g, '').trim()
    expect(cond).toBe(`always() && ${DRAFT}`)
    expect(cond).not.toMatch(/needs\./)
    expect(needsOf(job)).toContain(macos![0])
    expect(needsOf(job)).toContain('decide')
  })

  it('the registered job checks out the PR with persist-credentials: false (the gate reads its checkout line)', () => {
    const checkout = reporter![1].steps!.find((s) => String(s.uses).startsWith('actions/checkout@'))
    expect(checkout).toBeDefined()
    expect(checkout!.with?.['persist-credentials']).toBe(false)
  })

  it('the macOS job is the skippable one, needs decide, and its name is not registered', () => {
    const [, job] = macos!
    expect(needsOf(job)).toContain('decide')
    expect(String(job.if)).toContain("needs.decide.outputs.run != 'false'")
    expect(EXPECTED_CHECKS.map((c: { name: string }) => c.name)).not.toContain(job.name)
  })

  it('the decide job fails open: the step is continue-on-error and the macOS job never tests == true', () => {
    const text = readFileSync('.github/workflows/datetime-webkit.yml', 'utf8')
    expect(text).not.toMatch(/outputs\.run\s*==\s*'true'/)
    expect(text).toContain('continue-on-error: true')
    expect(text).toContain('.base-classifier/scripts/webkit-parity-needed.mjs')
  })
})

describe('scripts/webkit-parity-needed.mjs — the CLI the workflow runs', () => {
  const cli = (args: string[], input = '') => spawnSync('node', ['scripts/webkit-parity-needed.mjs', ...args], { input, encoding: 'utf8' })
  const rows = (...names: string[]) => names.map((n) => JSON.stringify({ filename: n })).join('\n')

  it('--verdict maps the pure verdict to the exit code', () => {
    expect(cli(['--verdict', '--decide-result', 'success', '--run', 'false', '--macos-result', 'skipped']).status).toBe(0)
    expect(cli(['--verdict', '--decide-result', 'success', '--run', 'true', '--macos-result', 'cancelled']).status).toBe(1)
    expect(cli(['--verdict']).status).toBe(1)
  })

  it('exit 0 only for a provably Playwright-neutral lockfile PR; 1 otherwise (and for unreadable locks)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'webkit-parity-'))
    writeFileSync(join(dir, 'base.json'), lock())
    writeFileSync(join(dir, 'head.json'), lock())
    writeFileSync(join(dir, 'bumped.json'), lock({ playwright: '2.0.0' }))
    const base = ['--event', 'pull_request', '--expect-count', '1', '--base-lock', `${dir}/base.json`]
    expect(cli([...base, '--head-lock', `${dir}/head.json`], rows('package-lock.json')).status).toBe(0)
    expect(cli([...base, '--head-lock', `${dir}/bumped.json`], rows('package-lock.json')).status).toBe(1)
    expect(cli([...base, '--head-lock', `${dir}/missing.json`], rows('package-lock.json')).status).toBe(1)
    expect(cli([...base, '--head-lock', `${dir}/head.json`], rows('lib/datetime/pht.ts')).status).toBe(1)
    expect(cli([...base, '--head-lock', `${dir}/head.json`], 'not json').status).toBe(1)
    expect(cli([...base, '--head-lock', `${dir}/head.json`], '').status).toBe(1)
    rmSync(dir, { recursive: true, force: true })
  })

  it('a usage error is not exit 0 (the workflow treats anything but 0 as "run it")', () => {
    expect(cli([], '').status).toBe(2)
    expect(cli(['--event', 'pull_request'], '').status).toBe(2)
  })
})
