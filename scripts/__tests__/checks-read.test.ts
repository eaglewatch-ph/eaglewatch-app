// A `gh pr checks` that could not answer used to be indistinguishable from a PR
// with no checks, and scripts/audit-merged-pr.mjs turns "no checks" into a
// public accusation: an issue titled "PR #N merged without green guards" that
// @-mentions the repo owner. One rate limit was enough to fabricate it.
//
// These tests pin both halves: the classifier that separates the three cases,
// and the audit script actually declining to accuse when the read fails.
import { describe, it, expect } from 'vitest'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { classifyChecksRead } from '../lib/checks-read.mjs'
import { REVIEW_CHECK, expectedFor } from '../lib/expected-checks.mjs'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

/** The files the stub PR claims to have changed — a guarded path, so gates apply. */
const STUB_PR_FILES = ['supabase/migrations/20260101000000_x.sql']

describe('classifyChecksRead', () => {
  it('reads the JSON even though gh exited non-zero (1 = a check failed, 8 = pending)', () => {
    const out = JSON.stringify([{ name: 'Static guards', bucket: 'fail' }])
    const read = classifyChecksRead({ ok: false, out, err: '' })
    expect(read.verdict).toBe('read')
    expect(read.checks).toEqual([{ name: 'Static guards', bucket: 'fail' }])
  })

  it('reports "none" only when gh said so on stderr', () => {
    const read = classifyChecksRead({
      ok: false,
      out: '',
      err: 'no checks reported on the fix/x branch',
    })
    expect(read.verdict).toBe('none')
  })

  // The bug, in one test: silence with no explanation is NOT "no checks".
  it.each([
    ['HTTP 502: Bad gateway', 'a transport failure'],
    ['API rate limit exceeded for user ID 1', 'a rate limit'],
    ['', 'silence with no stderr at all'],
  ])('reports "unreadable", not "none", for %s (%s)', (err) => {
    expect(classifyChecksRead({ ok: false, out: '', err }).verdict).toBe('unreadable')
  })

  it('reports "unreadable" for a body it cannot parse', () => {
    expect(classifyChecksRead({ ok: true, out: '{"truncated":', err: '' }).verdict).toBe('unreadable')
  })

  it('reports "unreadable" for valid JSON that is not a list of checks', () => {
    expect(classifyChecksRead({ ok: true, out: '{"message":"Not Found"}', err: '' }).verdict).toBe(
      'unreadable',
    )
  })
})

const HEAD = 'ae35c1a005871ccebbd7e9ed21473d04043edbed'

/** `gh api --paginate .../pulls/<n>/files --jq '.[].filename | tojson'` output: one JSON string per line. */
const filesOut = (files: string[]) => `printf '%s\\n' ${files.map((p) => `'${JSON.stringify(p)}'`).join(' ')}`

/**
 * A fake `gh` on PATH: answers `pr view` (with NO file list — the audit must not rely on
 * it); `api` serves the PR's files, the check runs and the statuses as scripted.
 */
function stubGh(checksBehaviour: string, statusesBehaviour = 'exit 0', filesBehaviour = filesOut(STUB_PR_FILES)) {
  const dir = mkdtempSync(join(tmpdir(), 'gh-stub-'))
  const prJson = JSON.stringify({
    number: 123,
    title: 'a PR that touches a guarded path',
    mergedAt: '2026-09-18T00:00:00Z',
    mergeCommit: { oid: 'abc1234567' },
    headRefOid: HEAD,
  })
  // The pipeline-guards run the genuine statuses point at (provenance: its path/event,
  // the PR + head it is about, a source commit on main), its verdict artifact, and the compare against main.
  // The vendored provenance module reads by the repository's real name (o/r), resolved from the placeholder path.
  const runJson = JSON.stringify({
    id: 1,
    path: '.github/workflows/pipeline-guards.yml',
    event: 'pull_request_target',
    // pull_request_target: head_sha is the PR head; the workflow source commit is the PR entry's base.sha.
    head_sha: HEAD,
    pull_requests: [{ number: 123, head: { sha: HEAD }, base: { ref: 'main', sha: 'c'.repeat(40) } }],
    run_attempt: 1,
    created_at: '2026-09-18T00:00:00Z',
    updated_at: '2026-09-18T00:05:00Z',
  })
  writeFileSync(
    join(dir, 'gh'),
    `#!/bin/bash\ncase "$1 $2" in\n  "api repos/{owner}/{repo}/commits/"*) echo '${'d'.repeat(40)}' ;;\n  "api repos/{owner}/{repo}/contents/"*) printf 'version: 1\\nproject: test\\nverify:\\n  full: x\\n  quick: y\\nci:\\n  review_check: ${REVIEW_CHECK}\\n' ;;\n  "pr view") echo '${prJson}' ;;\n  "pr list") echo '[]' ;;\n  "api --paginate") case "$3" in */pulls/*/files*) ${filesBehaviour} ;; *statuses*) ${statusesBehaviour} ;; *) ${checksBehaviour} ;; esac ;;\n  "api repos/{owner}/{repo}") echo 'o/r' ;;\n  "api repos/o/r") echo main ;;\n  "api repos/o/r/actions/runs/1") echo '${runJson}' ;;\n  "api repos/o/r/actions/runs/1/artifacts?per_page=100") echo 'pipeline-verdict_v2_${HEAD}_success_success_${REVIEW_CHECK ? 'success' : 'off'}' ;;\n  "api repos/o/r/compare/"*) echo ahead ;;\nesac\n`,
  )
  chmodSync(join(dir, 'gh'), 0o755)
  return dir
}

function runAudit(checksBehaviour: string, statusesBehaviour = 'exit 0', filesBehaviour?: string) {
  const dir = stubGh(checksBehaviour, statusesBehaviour, filesBehaviour)
  const outFile = join(dir, 'gh-output')
  writeFileSync(outFile, '')
  const res = spawnSync(process.execPath, ['scripts/audit-merged-pr.mjs', '123'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: outFile },
  })
  return { ...res, output: readFileSync(outFile, 'utf8') }
}

/** A successful check run for every obliged name that is a CHECK RUN (the status-only ones are not). */
function greenRuns(extraNames: string[] = []) {
  const names = [...expectedFor(STUB_PR_FILES).filter((c) => c.reportedBy !== 'status').map((c) => c.name), ...extraNames]
  return names
    .map((name, id) =>
      JSON.stringify({
        id,
        name,
        head_sha: HEAD,
        status: 'completed',
        conclusion: 'success',
        started_at: '2026-09-18T00:00:00Z',
        completed_at: '2026-09-18T00:05:00Z',
        details_url: 'https://github.com/o/r/actions/runs/1/job/1',
      }),
    )
    .join('\n')
}

/** The genuine pipeline-guards commit statuses the PR owes: posted by the Actions bot from run 1, inside its window. */
function pipelineStatuses(state = 'success') {
  return expectedFor(STUB_PR_FILES)
    .filter((c) => c.reportedBy === 'status')
    .map((c) => c.name)
    .map((context, id) =>
      JSON.stringify({
        id: 100 + id,
        context,
        state,
        created_at: '2026-09-18T00:03:00Z',
        target_url: 'https://github.com/o/r/actions/runs/1',
        creator: { login: 'github-actions[bot]' },
      }),
    )
    .join('\n')
}

// Each case spawns a real `node` (spawnSync) that runs the audit script against
// a bash stub of `gh`. Alone that is ~350ms a case, ~1.3s for the failed-read
// case (the script deliberately sleeps 1s before retrying an unreadable checks
// read) — but spawnSync blocks and process start-up is what a loaded machine
// starves: it hit the 5s default in a full-suite run. 30s covers ~20x slowdown.
describe('audit-merged-pr.mjs, end to end against a stub gh', { timeout: 30_000 }, () => {
  it('does NOT report a bypass when the checks read fails', () => {
    // Exactly the shape a rate limit takes: no stdout, an explanation on stderr
    // that is not "no checks reported", non-zero exit.
    const res = runAudit('echo "HTTP 502: Bad gateway" >&2; exit 1')

    expect(res.status).toBe(0)
    expect(res.output).toContain('bypassed<<')
    expect(res.output).toMatch(/bypassed<<__EOF_bypassed__\nfalse\n/)
    expect(res.output).not.toMatch(/bypassed<<__EOF_bypassed__\ntrue\n/)
    expect(res.stderr).toContain('Could not read checks')
    expect(res.stdout).not.toContain('BYPASS DETECTED')
  })

  it('still reports a real bypass when GitHub says there were no checks', () => {
    // The case that must keep working: a successful read of zero runs is a fact,
    // and a guarded PR with zero checks is exactly what this audit is for.
    // The check-runs read answers with an empty list and exit 0.
    const res = runAudit('exit 0')

    expect(res.status).toBe(0)
    expect(res.stdout).toContain('BYPASS DETECTED')
    expect(res.output).toMatch(/bypassed<<__EOF_bypassed__\ntrue\n/)
  })

  it('reports a clean merge when every obliged guard passed', () => {
    // Derived, not hard-coded: the obliged set grows when a gate is registered
    // (#1180 added "SQL arms"), and a literal list here would fail as though the
    // audit had regressed. The check-run guards are green runs; the two pipeline
    // guards are what they really are — commit statuses from the Actions bot.
    expect(expectedFor(STUB_PR_FILES).length).toBeGreaterThan(0)
    const res = runAudit(`echo '${greenRuns()}'`, `echo '${pipelineStatuses()}'`)

    expect(res.status).toBe(0)
    expect(res.stdout).toContain('Clean merge')
    expect(res.output).toMatch(/bypassed<<__EOF_bypassed__\nfalse\n/)
  })

  it('a SAME-NAME check run does not stand in for a missing pipeline status (it is named in a warning)', () => {
    const res = runAudit(`echo '${greenRuns(['Test integrity', 'Hard-stop scan'])}'`)

    expect(res.stdout).toContain('BYPASS DETECTED')
    expect(res.stdout).toContain('expected status "Hard-stop scan" never reported')
    expect(res.stderr).toContain('ignored a check run named "Hard-stop scan"')
  })

  it('a same-name successful check run cannot shadow a genuine FAILING status', () => {
    const res = runAudit(`echo '${greenRuns(['Hard-stop scan'])}'`, `echo '${pipelineStatuses('failure')}'`)

    expect(res.stdout).toContain('BYPASS DETECTED')
    expect(res.stdout).toContain('"Hard-stop scan" failed')
  })

  it('reports a bypass when a legacy commit status (Vercel) is red although every check run is green', () => {
    const red = JSON.stringify({ id: 1, context: 'Vercel', state: 'failure', created_at: '2026-09-18T00:06:00Z', target_url: 'https://vercel.com/x' })
    const res = runAudit(`echo '${greenRuns()}'`, `echo '${pipelineStatuses()}'; echo '${red}'`)

    expect(res.stdout).toContain('BYPASS DETECTED')
    expect(res.stdout).toContain('Vercel')
    expect(res.stdout).not.toContain('never reported')
  })

  // `gh pr view --json files` stops at 100 files, so a migration listed 140th used to oblige
  // nothing and a merge that skipped the replay guards passed the audit as clean.
  it('sees a check owed only by file #140 of a 150-file PR', () => {
    const files = Array.from({ length: 150 }, (_, i) =>
      i === 139 ? 'supabase/migrations/20260101000000_x.sql' : `lib/f${i}.ts`,
    )
    const appOnly = expectedFor(files.slice(0, 100))
    expect(appOnly.map((c) => c.name)).not.toContain('Replay from zero')
    const greenForFirst100 = appOnly
      .map((c, id) =>
        JSON.stringify({ id, name: c.name, head_sha: HEAD, status: 'completed', conclusion: 'success',
          started_at: '2026-09-18T00:00:00Z', completed_at: '2026-09-18T00:05:00Z', details_url: 'https://x/1' }),
      )
      .join('\n')
    const res = runAudit(`echo '${greenForFirst100}'`, 'exit 0', filesOut(files))

    expect(res.stdout).toContain('150 file(s) changed')
    expect(res.stdout).toContain('BYPASS DETECTED')
    expect(res.stdout).toContain('Replay from zero')
  })

  it('does NOT report a bypass when the file list cannot be read', () => {
    const res = runAudit('exit 0', 'exit 0', 'echo "HTTP 502: Bad gateway" >&2; exit 1')

    expect(res.status).toBe(0)
    expect(res.stderr).toContain('Could not read the files PR #123 changes')
    expect(res.output).toMatch(/bypassed<<__EOF_bypassed__\nfalse\n/)
    expect(res.stdout).not.toContain('BYPASS DETECTED')
  })

  it('does NOT report a bypass when a file-list line is not a JSON string', () => {
    const res = runAudit('exit 0', 'exit 0', `echo '{"truncated":'`)

    expect(res.stderr).toContain('Could not read the files PR #123 changes')
    expect(res.stdout).not.toContain('BYPASS DETECTED')
  })
})
