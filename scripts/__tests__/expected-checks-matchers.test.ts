// Unit test for the expected-checks registry guard's matchers
// (`scripts/lib/expected-checks-matchers.mjs`, used by `npm run lint:checks`).
//
// This guard is the meta-guard: `npm run merge` refuses to merge a PR whose
// obliged checks did not report, and "obliged" is DERIVED from what this
// guard says is registered. If it goes blind — a matcher that matches nothing,
// or one that matches too much — every other guard behind it can quietly stop
// gating, and the PR shows a plain green checkmark either way. So, same
// discipline as `scripts/__tests__/tap-target-matchers.test.ts`: the
// assertions below are dominated by NEGATIVES — what must NOT satisfy each
// matcher — because a happy-path-only test would pass against a guard that
// had gone silently blind.
//
// ── The two scopes, and why both directions are pinned ─────────────────────
//
// Ten fail-open shapes were measured against the REAL guard before the rewrite
// this file now covers (each one: a CONTROL proving the ordinary spelling is
// seen, plus the alternate spelling reading identically to the thing being
// absent). Closing them needed the module to read workflow text at two
// different scopes, and the obvious "simplification" in either direction
// reopens holes:
//
//   * RAW SCOPE — `triggersOnPullRequest`. Over-flagging fails LOUD; a MISSED
//     trigger silently removes a merge gate. So a `pull_request:` in a comment
//     or a `run: |` block still counts, on purpose. Tests marked RAW SCOPE
//     exist to stop someone "fixing" that false positive by stripping.
//   * STRUCTURE SCOPE — job resolution. A DECOY that resolves a registration
//     silently makes it unsatisfiable, so comments, block-scalar bodies, step
//     names, `with:` keys and `env:` keys must NOT resolve a job. Tests marked
//     STRUCTURE SCOPE exist to stop someone widening the walker back to a
//     regex over raw text.
//
// This file covers the matchers that read WORKFLOW TEXT. It does not duplicate
// ./expected-checks-advisory.test.ts, which covers the DATA in
// scripts/lib/expected-checks.mjs (EXPECTED_CHECKS/ADVISORY_CHECKS) and the
// merge verdict built from it.

import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync, readdirSync, readFileSync } from 'node:fs'
import { spawnSync, execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import {
  PULL_REQUEST_TRIGGER,
  triggersOnPullRequest,
  stripYamlNoise,
  parseWorkflowJobs,
  reportedCheckNames,
  unregisteredWorkflows,
  unregisteredJobs,
  orphanedRegistrations,
  advisoryProblems,
  nonGatingJobProblems,
  unparsedJobBlocks,
  parseTriggerPaths,
  pathDriftProblems,
  listRootTsFiles,
  KNOWN_NON_GATES,
} from '../lib/expected-checks-matchers.mjs'
import { NON_GATING_JOBS, EXPECTED_CHECKS } from '../lib/expected-checks.mjs'

// ── pull_request trigger predicate (RAW SCOPE) ──────────────────────────────

describe('triggersOnPullRequest', () => {
  it('matches the canonical 2-space on: / pull_request: shape', () => {
    expect(triggersOnPullRequest('on:\n  pull_request:\n    paths:\n      - "app/**"\n')).toBe(true)
    // Real fixture, lifted from claude-code-review.yml: no `paths:` sub-key.
    expect(
      triggersOnPullRequest(
        'on:\n  pull_request:\n    types: [opened, synchronize, ready_for_review, reopened]\n    paths-ignore:\n      - "docs/**"\n',
      ),
    ).toBe(true)
    // A workflow may declare push AND pull_request; either order.
    expect(triggersOnPullRequest('on:\n  push:\n    branches: [main]\n  pull_request:\n    paths:\n')).toBe(true)
  })

  it('matches pull_request_target — was a documented hole, now closed', () => {
    // INVERTED long ago. This used to assert `false`, justified as "a silent
    // miss is the safe direction for a meta-guard." It is not: an unseen
    // trigger is never obliged to register in EXPECTED_CHECKS, so the workflow
    // can go red without blocking a merge.
    expect(triggersOnPullRequest('on:\n  pull_request_target:\n    types: [opened]\n')).toBe(true)
    expect(triggersOnPullRequest('on:\n  push:\n    branches: [main]\n  pull_request_target:\n    paths:\n')).toBe(true)
  })

  it('matches flow-style triggers', () => {
    expect(triggersOnPullRequest('on: [pull_request]\n')).toBe(true)
    expect(triggersOnPullRequest('on: { pull_request: {} }\n')).toBe(true)
    expect(triggersOnPullRequest('on: [push, pull_request]\n')).toBe(true)
    expect(triggersOnPullRequest('"on": [pull_request_target]\n')).toBe(true)
    expect(triggersOnPullRequest("'on': { pull_request: { paths: ['app/**'] } }\n")).toBe(true)
  })

  // ── The four MEASURED fail-open trigger shapes, one test each ─────────────

  it('MEASURED HOLE, now closed: a QUOTED pull_request block key', () => {
    // `"on":` is the spelling a repo adopts after YAML 1.1 reads a bare `on`
    // as the boolean true — and quoting one key invites quoting its siblings.
    // Before the fix this read exactly like a workflow with no PR trigger at
    // all, so the workflow was never obliged to register and could go red
    // without blocking a merge.
    expect(triggersOnPullRequest('"on":\n  "pull_request":\n    paths:\n      - "lib/**"\n')).toBe(true)
    expect(triggersOnPullRequest("on:\n  'pull_request':\n    paths:\n      - 'lib/**'\n")).toBe(true)
    expect(triggersOnPullRequest('on:\n  "pull_request_target":\n    types: [opened]\n')).toBe(true)
  })

  it('MEASURED HOLE, now closed: a trigger key at an indent other than 2', () => {
    // This repo writes 2-space YAML, but 4-space is valid YAML that GitHub
    // runs identically. The old matcher was anchored to exactly two spaces
    // and read this as no trigger. INVERTED from the previous test file,
    // which asserted `false` and called it a "correct rejection" — it was not
    // a rejection of anything, it was a blind spot in the silent direction.
    expect(triggersOnPullRequest('on:\n    pull_request:\n        types: [opened]\n')).toBe(true)
    expect(triggersOnPullRequest('on:\n   pull_request:\n')).toBe(true)
  })

  it('MEASURED HOLE, now closed: a block SEQUENCE of events under on:', () => {
    expect(triggersOnPullRequest('on:\n  - push\n  - pull_request\n')).toBe(true)
    expect(triggersOnPullRequest('on:\n  - pull_request_target\n')).toBe(true)
    expect(triggersOnPullRequest("on:\n  - 'pull_request'\n")).toBe(true)
  })

  it('MEASURED HOLE, now closed: a plain-scalar single event on the on: line', () => {
    expect(triggersOnPullRequest('on: pull_request\n')).toBe(true)
    expect(triggersOnPullRequest('"on": pull_request_target\n')).toBe(true)
    expect(triggersOnPullRequest('on: pull_request   \n')).toBe(true)
  })

  // ── Negatives: the shapes that must stay invisible ────────────────────────

  it('does NOT match the other pull_request_* events, which are not PR-check triggers', () => {
    // Carried by `(?![\w-])`: `_` is a word character, so `pull_request`
    // immediately followed by `_review` yields no boundary. If this ever
    // flips, the guard would start demanding registration from
    // comment-triggered workflows like claude.yml.
    expect(triggersOnPullRequest('on:\n  pull_request_review:\n    types: [submitted]\n')).toBe(false)
    expect(triggersOnPullRequest('on:\n  pull_request_review_comment:\n    types: [created]\n')).toBe(false)
    expect(triggersOnPullRequest('on: [pull_request_review_comment]\n')).toBe(false)
    expect(triggersOnPullRequest('on:\n  - pull_request_review\n')).toBe(false)
    expect(triggersOnPullRequest('on: pull_request_review\n')).toBe(false)
    // The widened block-key alternative must not swallow a hyphenated
    // lookalike either.
    expect(triggersOnPullRequest('on:\n  pull_request-ish:\n')).toBe(false)
  })

  it('does NOT match workflow_call-only or issue_comment-only workflows', () => {
    // broken-main-issue.yml's real shape.
    expect(triggersOnPullRequest('on:\n  workflow_call:\n    inputs:\n      pr_number:\n')).toBe(false)
    // claude.yml's real shape — comment/review triggers, no `pull_request:`.
    expect(
      triggersOnPullRequest(
        'on:\n  issue_comment:\n    types: [created]\n  pull_request_review_comment:\n    types: [created]\n',
      ),
    ).toBe(false)
    // definer-drift.yml's real shape.
    expect(triggersOnPullRequest('on:\n  schedule:\n    - cron: "0 3 * * *"\n  workflow_dispatch:\n')).toBe(false)
  })

  it('does NOT match a bare mention with no key colon, or a column-0 key', () => {
    // A prose mention inside a comment has a `#` between the indent and the
    // word, so the block-key alternative cannot reach it.
    expect(triggersOnPullRequest('# this workflow has no pull_request: trigger\non:\n  push:\n')).toBe(false)
    // A shell line testing the event name is not a mapping key.
    expect(triggersOnPullRequest('    steps:\n      - run: if [ "$EVENT" != "pull_request" ]; then\n')).toBe(false)
    // `[ \t]` rather than `\s`: `\s` matches a newline, so `^\s+` could start
    // on a blank line and finish on a column-0 key the next line down. A
    // top-level `pull_request:` at column 0 is not a trigger (triggers live
    // under `on:`), and must not match through a preceding blank line.
    expect(triggersOnPullRequest('on:\n  push:\n\npull_request:\n  not-a-trigger: true\n')).toBe(false)
  })

  it('RAW SCOPE: a pull_request: inside a comment block or a run: | heredoc STILL matches', () => {
    // DO NOT "FIX" THIS by feeding stripYamlNoise to the trigger predicate.
    // It is the deliberate opposite of the job-resolution scope below, and
    // the reason is polarity, not consistency: over-flagging here produces an
    // unexpected "not registered" finding that a human reads and dismisses,
    // while a missed trigger silently removes a merge gate and nobody finds
    // out. Stripping would convert loud noise into silent loss.
    expect(
      triggersOnPullRequest('notes: |\n  pull_request:\n    historical trigger, no longer used\non:\n  workflow_call: {}\n'),
    ).toBe(true)
    expect(
      triggersOnPullRequest('jobs:\n  x:\n    steps:\n      - run: |\n          cat <<YML\n          pull_request:\n          YML\n'),
    ).toBe(true)
  })

  it('the flow-form alternative cannot reach across a newline into the body', () => {
    // `[^\n]*` keeps the flow branch on the `on:` line. Asserted on the regex
    // directly, because the block-key alternative is now indent-agnostic and
    // would match an indented prose line on its own — a different (and
    // deliberately loud) reason.
    const flowOnly = new RegExp(PULL_REQUEST_TRIGGER.source.split('|^["\']?on').slice(-1)[0], 'm')
    expect(flowOnly.test('on: { workflow_call: {} }\n      pull_request: mentioned in prose\n')).toBe(false)
  })

  it('the `m` flag is load-bearing on every alternative', () => {
    // Without `m`, `^` only matches at index 0 — so a `pull_request:` on any
    // line but the first, and any `on:` line preceded by a comment header,
    // would stop matching.
    expect(PULL_REQUEST_TRIGGER.flags).toContain('m')
    expect(triggersOnPullRequest('# header comment\n# another\non: [pull_request]\n')).toBe(true)
    expect(triggersOnPullRequest('name: Some workflow\n\non:\n  pull_request:\n')).toBe(true)
  })
})

// ── stripYamlNoise (STRUCTURE SCOPE, the blanking pass) ─────────────────────

describe('stripYamlNoise', () => {
  it('preserves line count so reported line numbers stay true', () => {
    const src = 'a: 1\n# comment\nb: |\n  body\n  more\nc: 2\n'
    expect(stripYamlNoise(src).split('\n')).toHaveLength(src.split('\n').length)
  })

  it('blanks a block scalar body but keeps the key line and the next sibling', () => {
    const out = stripYamlNoise('    steps:\n      - run: |\n          name: Static guards\n          echo hi\n      - run: echo done\n')
    expect(out).not.toContain('name: Static guards')
    expect(out).toContain('- run: |')
    expect(out).toContain('- run: echo done')
  })

  it('closes a block scalar as soon as a line dedents to or past the KEY column', () => {
    // `- run: |` puts the key at column 8 even though the dash is at 6, so
    // the body is everything indented past 8. A following step at 6 must NOT
    // be swallowed — swallowing it would erase real structure and could hide
    // a job, which is the fail-LOUD direction but still wrong.
    const out = stripYamlNoise('      - run: |\n          swallowed\n      - name: kept\n')
    expect(out).not.toContain('swallowed')
    expect(out).toContain('- name: kept')
  })

  it('handles every block-scalar indicator, not just a bare pipe', () => {
    for (const ind of ['|', '>', '|-', '>-', '|+', '>+', '|2', '|2-']) {
      const out = stripYamlNoise(`    body: ${ind}\n      decoy: value\n`)
      expect(out, `indicator ${ind}`).not.toContain('decoy: value')
    }
  })

  it('does NOT treat a plain scalar containing a pipe as a block scalar', () => {
    // `run: a | b` is a pipeline, not a block scalar — blanking from here
    // would erase the rest of the job.
    const out = stripYamlNoise('    run: cat a | wc -l\n    name: Static guards\n')
    expect(out).toContain('name: Static guards')
  })

  it('blanks whole-line comments and strips trailing ones, quote-aware', () => {
    expect(stripYamlNoise('# name: Static guards\n')).toBe('\n')
    expect(stripYamlNoise('    name: Foo  # keep in sync\n')).toBe('    name: Foo\n')
    // A `#` inside a quoted scalar is data, not a comment.
    expect(stripYamlNoise('    name: "Foo # bar"\n')).toBe('    name: "Foo # bar"\n')
    // A `#` with no preceding whitespace is part of the value (YAML rule).
    expect(stripYamlNoise('    name: Foo#bar\n')).toBe('    name: Foo#bar\n')
  })

  it('normalises CRLF so the [ \\t]*$-anchored tests still fire', () => {
    // A trailing `\r` is not a space, so every end-anchored check in this
    // module would silently stop matching on a CRLF file. That exact trap
    // cost check-claude-md.mjs an extra pass; pinned here rather than
    // rediscovered.
    const out = stripYamlNoise('    steps:\r\n      - run: |\r\n          decoy: here\r\n      - name: kept\r\n')
    expect(out).not.toContain('decoy: here')
    expect(out).toContain('- name: kept')
  })
})

// ── parseWorkflowJobs (STRUCTURE SCOPE, the walker) ─────────────────────────

const JOB = (extra: string) =>
  `on:\n  pull_request:\njobs:\n  guards:\n    name: Renamed job\n    runs-on: ubuntu-latest\n${extra}`

describe('parseWorkflowJobs', () => {
  it('reads a job key and its own name:', () => {
    const { jobs, unparsed, hasJobsBlock } = parseWorkflowJobs(
      'name: Static guards\non:\n  pull_request:\njobs:\n  guards:\n    name: Static guards\n    runs-on: ubuntu-latest\n',
    )
    expect(hasJobsBlock).toBe(true)
    expect(unparsed).toEqual([])
    expect(jobs).toEqual([{ key: 'guards', name: 'Static guards', line: 5 }])
    // The workflow's OWN top-level `name:` is not a job and must not appear.
    expect(jobs).toHaveLength(1)
  })

  it('records name: null for a nameless job — that is data, not a gap', () => {
    // `gh pr checks` reports the jobs: key when a job has no name:, which is
    // exactly how claude-review reports. See reportedCheckNames.
    const { jobs } = parseWorkflowJobs('on:\n  pull_request:\njobs:\n  claude-review:\n    runs-on: ubuntu-latest\n')
    expect(jobs).toEqual([{ key: 'claude-review', name: null, line: 4 }])
  })

  it('unquotes a quoted job name, and rejects an unterminated quote', () => {
    expect(parseWorkflowJobs('jobs:\n  a:\n    name: "Static guards"\n').jobs[0].name).toBe('Static guards')
    expect(parseWorkflowJobs("jobs:\n  a:\n    name: 'Static guards'\n").jobs[0].name).toBe('Static guards')
    expect(parseWorkflowJobs("jobs:\n  a:\n    name: 'It''s fine'\n").jobs[0].name).toBe("It's fine")
    // `name: 'Static guards` (no closing quote) is INVALID YAML — GitHub
    // would refuse the workflow. The old regex matched it anyway. Now the
    // value keeps its stray quote and simply fails to equal the registered
    // name, which is the fail-LOUD direction.
    expect(parseWorkflowJobs("jobs:\n  a:\n    name: 'Static guards\n").jobs[0].name).not.toBe('Static guards')
  })

  it('accepts a quoted job KEY', () => {
    expect(parseWorkflowJobs('jobs:\n  "claude-review":\n    runs-on: x\n').jobs[0].key).toBe('claude-review')
  })

  it('tolerates a trailing comment after a job name', () => {
    // The old regex required nothing but whitespace after the value, so
    // `name: Static guards  # keep in sync` read as a RENAMED job and the
    // guard reported a false orphan.
    expect(parseWorkflowJobs('jobs:\n  a:\n    name: Static guards  # keep in sync\n').jobs[0].name).toBe('Static guards')
  })

  it('finds jobs at any indent, not just two spaces', () => {
    const { jobs } = parseWorkflowJobs('jobs:\n    guards:\n        name: Static guards\n')
    expect(jobs).toEqual([{ key: 'guards', name: 'Static guards', line: 2 }])
  })

  // ── The MEASURED decoys, one test each. Every one of these resolved a
  //    registration before the rewrite. ────────────────────────────────────

  it('STRUCTURE SCOPE — MEASURED HOLE, now closed: a name: inside a run: | heredoc', () => {
    const { jobs } = parseWorkflowJobs(
      JOB('    steps:\n      - run: |\n          cat <<YML\n          name: Static guards\n          YML\n'),
    )
    expect(jobs.map((j) => j.name)).toEqual(['Renamed job'])
  })

  it('STRUCTURE SCOPE — MEASURED HOLE, now closed: a split-dash step name (`-` alone on its line)', () => {
    const { jobs } = parseWorkflowJobs(JOB('    steps:\n      -\n        name: Static guards\n        run: echo hi\n'))
    expect(jobs.map((j) => j.name)).toEqual(['Renamed job'])
  })

  it('STRUCTURE SCOPE — MEASURED HOLE, now closed: an upload-artifact `with: name:`', () => {
    // e2e.yml really does carry `          name: playwright-report` on its own
    // line, with only whitespace before it — so the old docblock's claim that
    // "a step is always written `- name: …` on one line" was already false in
    // this repo when it was written.
    const { jobs } = parseWorkflowJobs(
      JOB('    steps:\n      - uses: actions/upload-artifact@v4\n        with:\n          name: Static guards\n          path: out/\n'),
    )
    expect(jobs.map((j) => j.name)).toEqual(['Renamed job'])
  })

  it('STRUCTURE SCOPE — MEASURED HOLE, now closed: a job-level `env:` key called name', () => {
    const { jobs } = parseWorkflowJobs(JOB('    env:\n      name: Static guards\n'))
    expect(jobs.map((j) => j.name)).toEqual(['Renamed job'])
  })

  it('STRUCTURE SCOPE — MEASURED HOLE, now closed: a 2-space job key inside a TOP-LEVEL block scalar', () => {
    // A top-level `notes: |` puts its body at 2 spaces — exactly the indent
    // the old job-KEY matcher demanded — so prose could invent a job.
    const { jobs } = parseWorkflowJobs(
      'on:\n  pull_request:\nnotes: |\n  claude-review:\n    prose about a job that no longer exists\njobs:\n  renamed-review:\n    runs-on: ubuntu-latest\n',
    )
    expect(jobs.map((j) => j.key)).toEqual(['renamed-review'])
  })

  it('STRUCTURE SCOPE: a commented-out job resolves nothing', () => {
    const { jobs } = parseWorkflowJobs(JOB('    # was:\n    #   name: Static guards\n'))
    expect(jobs.map((j) => j.name)).toEqual(['Renamed job'])
  })

  it('STRUCTURE SCOPE: a name: nested under strategy/matrix is not the job name', () => {
    const { jobs } = parseWorkflowJobs(JOB('    strategy:\n      matrix:\n        name: Static guards\n'))
    expect(jobs.map((j) => j.name)).toEqual(['Renamed job'])
  })

  it('STRUCTURE SCOPE: a second job cannot lend its name to the first', () => {
    const { jobs } = parseWorkflowJobs('jobs:\n  a:\n    runs-on: x\n  b:\n    name: Static guards\n')
    expect(jobs).toEqual([
      { key: 'a', name: null, line: 2 },
      { key: 'b', name: 'Static guards', line: 4 },
    ])
  })

  // ── FAIL-CLOSED backstop: what it cannot read, it reports ────────────────

  it('FAILS CLOSED on a flow-style job body', () => {
    const { jobs, unparsed } = parseWorkflowJobs('jobs:\n  guards: { name: Static guards }\n')
    expect(unparsed).toHaveLength(1)
    expect(unparsed[0]).toContain('flow-style job body is not parsed')
    // The job is still listed, but WITHOUT a resolved name — so it cannot
    // silently satisfy a registration.
    expect(jobs).toEqual([{ key: 'guards', name: null, line: 2 }])
  })

  it('FAILS CLOSED on a flow-style jobs map', () => {
    const { unparsed } = parseWorkflowJobs('jobs: { guards: { name: Static guards } }\n')
    expect(unparsed[0]).toContain('flow-style jobs map is not parsed')
  })

  it('FAILS CLOSED on a block-scalar or empty job name', () => {
    expect(parseWorkflowJobs('jobs:\n  a:\n    name: >\n      Static guards\n').unparsed[0]).toContain(
      'block-scalar `name: >`',
    )
    expect(parseWorkflowJobs('jobs:\n  a:\n    name:\n      - Static guards\n').unparsed[0]).toContain(
      '`name:` with no inline value',
    )
  })

  it('FAILS CLOSED on a duplicate top-level jobs: key', () => {
    const { unparsed } = parseWorkflowJobs('jobs:\n  a:\n    name: One\njobs:\n  b:\n    name: Two\n')
    expect(unparsed[0]).toContain('`jobs:` appears 2 times')
  })

  it('FAILS CLOSED on a line inside jobs: that is not a key mapping', () => {
    const { unparsed } = parseWorkflowJobs('jobs:\n  a:\n    name: One\n  just a bare scalar\n')
    expect(unparsed[0]).toContain('is not a `key:` mapping')
  })

  it('reports hasJobsBlock:false for a workflow with no jobs: at all', () => {
    expect(parseWorkflowJobs('on:\n  pull_request:\n').hasJobsBlock).toBe(false)
  })

  it('does not mistake a nested or block-scalar `jobs:` for the real one', () => {
    const { jobs, hasJobsBlock } = parseWorkflowJobs(
      'notes: |\n  jobs:\n    fake:\n      name: Static guards\njobs:\n  real:\n    name: Real job\n',
    )
    expect(hasJobsBlock).toBe(true)
    expect(jobs).toEqual([{ key: 'real', name: 'Real job', line: 6 }])
  })

  it('does not read `image: node:20` as the key `image: node`', () => {
    // YAML ends a bare key at the first `:` followed by a space or EOL.
    const { jobs, unparsed } = parseWorkflowJobs('jobs:\n  a:\n    container:\n      image: node:20\n    name: Static guards\n')
    expect(unparsed).toEqual([])
    expect(jobs[0].name).toBe('Static guards')
  })
})

// ── reportedCheckNames ──────────────────────────────────────────────────────

describe('reportedCheckNames', () => {
  it('reports a job by its name:, and a nameless job by its key', () => {
    const names = reportedCheckNames('jobs:\n  guards:\n    name: Static guards\n  claude-review:\n    runs-on: x\n')
    expect([...names].sort()).toEqual(['Static guards', 'claude-review'])
  })

  it('a NAMED job is NOT reachable by its key — gh reports the name only', () => {
    // The negative that keeps `name ?? key` from becoming `name || key` or a
    // union of both: `gh pr checks` shows `Typecheck`, never `typecheck`, for
    // a job that declares a name. A union would let a registration resolve
    // against a string no check ever reports under.
    const names = reportedCheckNames('jobs:\n  typecheck:\n    name: Typecheck\n')
    expect(names.has('Typecheck')).toBe(true)
    expect(names.has('typecheck')).toBe(false)
  })
})

// ── KNOWN_NON_GATES — held to the same "every entry has a reason" bar ──────

describe('KNOWN_NON_GATES', () => {
  it('gives every entry a non-empty reason', () => {
    expect(KNOWN_NON_GATES.size).toBeGreaterThan(0)
    for (const [file, reason] of KNOWN_NON_GATES) {
      expect(reason?.trim(), `${file} has no reason`).toBeTruthy()
    }
  })
})

// ── unregisteredWorkflows (Direction 1) ─────────────────────────────────────

describe('unregisteredWorkflows', () => {
  it('flags a PR-triggering workflow that is neither registered nor excused', () => {
    const bodies = new Map([
      ['.github/workflows/new-guard.yml', 'on:\n  pull_request:\n    paths:\n      - "lib/**"\njobs:\n  x:\n    name: New guard\n'],
    ])
    const problems = unregisteredWorkflows(bodies, new Set(), KNOWN_NON_GATES)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('.github/workflows/new-guard.yml')
    expect(problems[0]).toContain('not registered in scripts/lib/expected-checks.mjs')
  })

  it('flags one written with a QUOTED trigger key — the measured hole, end to end', () => {
    const bodies = new Map([
      ['.github/workflows/new-guard.yml', '"on":\n  "pull_request":\n    paths:\n      - "lib/**"\njobs:\n  x:\n    name: New guard\n'],
    ])
    expect(unregisteredWorkflows(bodies, new Set(), KNOWN_NON_GATES)).toHaveLength(1)
  })

  it('does not flag a workflow that does not trigger on pull_request', () => {
    const bodies = new Map([
      ['.github/workflows/nightly.yml', 'on:\n  schedule:\n    - cron: "0 0 * * *"\n'],
    ])
    expect(unregisteredWorkflows(bodies, new Set(), KNOWN_NON_GATES)).toEqual([])
  })

  it('does not flag a workflow that is registered', () => {
    const bodies = new Map([
      ['.github/workflows/static-guards.yml', 'on:\n  pull_request:\n    paths:\n      - "app/**"\n'],
    ])
    const registered = new Set(['.github/workflows/static-guards.yml'])
    expect(unregisteredWorkflows(bodies, registered, KNOWN_NON_GATES)).toEqual([])
  })

  it('does not flag a workflow that is in KNOWN_NON_GATES', () => {
    const bodies = new Map([
      ['.github/workflows/claude-code-review.yml', 'on:\n  pull_request:\n    types: [opened]\n'],
    ])
    expect(unregisteredWorkflows(bodies, new Set(), KNOWN_NON_GATES)).toEqual([])
  })
})

// ── orphanedRegistrations (Direction 2) ─────────────────────────────────────

describe('orphanedRegistrations', () => {
  it('flags a registration whose workflow file is missing from the Map', () => {
    const checks = [{ name: 'Ghost check', workflow: '.github/workflows/does-not-exist.yml' }]
    const problems = orphanedRegistrations(checks, new Map())
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('.github/workflows/does-not-exist.yml, which does not exist')
  })

  it('flags a registration whose job name: no longer matches', () => {
    const checks = [{ name: 'Static guards', workflow: '.github/workflows/static-guards.yml' }]
    const bodies = new Map([
      ['.github/workflows/static-guards.yml', 'jobs:\n  guards:\n    name: Renamed job\n'],
    ])
    const problems = orphanedRegistrations(checks, bodies)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('no job with `name: Static guards`')
  })

  it('STILL flags it when a run: | heredoc prints the old name — the measured hole, end to end', () => {
    const checks = [{ name: 'Static guards', workflow: '.github/workflows/static-guards.yml' }]
    const bodies = new Map([
      [
        '.github/workflows/static-guards.yml',
        'jobs:\n  guards:\n    name: Renamed job\n    steps:\n      - run: |\n          echo "renamed from"\n          name: Static guards\n',
      ],
    ])
    expect(orphanedRegistrations(checks, bodies)).toHaveLength(1)
  })

  it('does not flag a registration whose name still matches', () => {
    const checks = [{ name: 'Static guards', workflow: '.github/workflows/static-guards.yml' }]
    const bodies = new Map([
      ['.github/workflows/static-guards.yml', 'jobs:\n  guards:\n    name: Static guards\n'],
    ])
    expect(orphanedRegistrations(checks, bodies)).toEqual([])
  })

  it('accepts a nameless job registered by its jobs: key', () => {
    // `gh pr checks` reports the key for a job with no name:, so such a
    // registration IS satisfiable and reporting it would be a false orphan.
    const checks = [{ name: 'claude-review', workflow: '.github/workflows/claude-code-review.yml' }]
    const bodies = new Map([
      ['.github/workflows/claude-code-review.yml', 'jobs:\n  claude-review:\n    runs-on: ubuntu-latest\n'],
    ])
    expect(orphanedRegistrations(checks, bodies)).toEqual([])
  })
})

// ── advisoryProblems (Direction 3) ──────────────────────────────────────────

describe('advisoryProblems', () => {
  const WORKFLOW_DIR = '.github/workflows'

  it('flags an entry with no reason', () => {
    const advisory = new Map([['claude-review', '']])
    const bodies = new Map([
      ['.github/workflows/claude-code-review.yml', 'jobs:\n  claude-review:\n    runs-on: ubuntu-latest\n'],
    ])
    const problems = advisoryProblems(advisory, new Set(), bodies, KNOWN_NON_GATES, WORKFLOW_DIR)
    expect(problems.some((p) => p.includes('has no reason'))).toBe(true)
  })

  it('flags an entry that is also a registered gate', () => {
    const advisory = new Map([['Static guards', 'some reason']])
    const bodies = new Map([
      ['.github/workflows/static-guards.yml', 'jobs:\n  guards:\n    name: Static guards\n'],
    ])
    const problems = advisoryProblems(advisory, new Set(['Static guards']), bodies, KNOWN_NON_GATES, WORKFLOW_DIR)
    expect(problems.some((p) => p.includes('BOTH EXPECTED_CHECKS and ADVISORY_CHECKS'))).toBe(true)
  })

  it('flags an entry naming a job nothing defines', () => {
    const advisory = new Map([['ghost-job', 'some reason']])
    const bodies = new Map([
      ['.github/workflows/static-guards.yml', 'jobs:\n  guards:\n    name: Static guards\n'],
    ])
    const problems = advisoryProblems(advisory, new Set(), bodies, KNOWN_NON_GATES, WORKFLOW_DIR)
    expect(problems.some((p) => p.includes('no workflow in .github/workflows defines a job'))).toBe(true)
  })

  it('STILL flags it when a block scalar invents the job — the measured hole, end to end', () => {
    const advisory = new Map([['claude-review', 'some reason']])
    const bodies = new Map([
      [
        '.github/workflows/claude-code-review.yml',
        'notes: |\n  claude-review:\n    prose about a job that no longer exists\njobs:\n  renamed-review:\n    runs-on: ubuntu-latest\n',
      ],
    ])
    const problems = advisoryProblems(advisory, new Set(), bodies, KNOWN_NON_GATES, WORKFLOW_DIR)
    expect(problems.some((p) => p.includes('no workflow in .github/workflows defines a job'))).toBe(true)
  })

  it('flags an entry whose owning workflow is not in KNOWN_NON_GATES', () => {
    const advisory = new Map([['Some real gate', 'reason']])
    const bodies = new Map([
      ['.github/workflows/static-guards.yml', 'jobs:\n  guards:\n    name: Some real gate\n'],
    ])
    const problems = advisoryProblems(advisory, new Set(), bodies, KNOWN_NON_GATES, WORKFLOW_DIR)
    expect(problems.some((p) => p.includes('not in KNOWN_NON_GATES'))).toBe(true)
  })

  it('is clean for the real claude-review entry against its real shape', () => {
    const advisory = new Map([['claude-review', ADVISORY_CHECKS_REASON]])
    const bodies = new Map([
      ['.github/workflows/claude-code-review.yml', 'jobs:\n  claude-review:\n    runs-on: ubuntu-latest\n'],
    ])
    expect(advisoryProblems(advisory, new Set(), bodies, KNOWN_NON_GATES, WORKFLOW_DIR)).toEqual([])
  })
})

const ADVISORY_CHECKS_REASON = 'AI review bot — advisory commentary by nature; a merge must never depend on it.'

// ── unparsedJobBlocks (Direction 4, the fail-closed backstop) ───────────────

describe('unparsedJobBlocks', () => {
  it('is silent on a workflow it can fully read', () => {
    const bodies = new Map([
      ['.github/workflows/ok.yml', 'on:\n  pull_request:\njobs:\n  guards:\n    name: Static guards\n    runs-on: x\n'],
    ])
    expect(unparsedJobBlocks(bodies)).toEqual([])
  })

  it('reports a workflow with no jobs: block', () => {
    const bodies = new Map([['.github/workflows/odd.yml', 'on:\n  pull_request:\n']])
    const problems = unparsedJobBlocks(bodies)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('no top-level `jobs:` block found')
  })

  it('reports every construct the walker could not read, named by file', () => {
    const bodies = new Map([['.github/workflows/flow.yml', 'jobs:\n  guards: { name: Static guards }\n']])
    const problems = unparsedJobBlocks(bodies)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('.github/workflows/flow.yml')
    expect(problems[0]).toContain('flow-style job body is not parsed')
  })
})

// ── The decoy tests above all put the job's OWN name FIRST, so a walker that
//    accepted a `name:` at ANY depth would still pass them — the first match
//    wins and the decoy is never reached. These are the versions that actually
//    exercise the direct-child rule: the job has no name of its own, or its
//    name comes AFTER the decoy. Added because the positive control caught the
//    weakness: reverting the indent check left the suite green. ──────────────

describe('parseWorkflowJobs — decoys with no real name to shadow them', () => {
  const NAMELESS = (extra: string) => `jobs:\n  guards:\n    runs-on: ubuntu-latest\n${extra}`

  it('a NAMELESS job is not given a name by an upload-artifact `with: name:`', () => {
    const body = NAMELESS(
      '    steps:\n      - uses: actions/upload-artifact@v4\n        with:\n          name: Static guards\n          path: out/\n',
    )
    expect(parseWorkflowJobs(body).jobs).toEqual([{ key: 'guards', name: null, line: 2 }])
    // The check name it reports stays the jobs: key, which is what `gh` shows.
    expect([...reportedCheckNames(body)]).toEqual(['guards'])
  })

  it('a NAMELESS job is not given a name by a step `- name:`', () => {
    const body = NAMELESS('    steps:\n      - name: Static guards\n        run: echo hi\n')
    expect([...reportedCheckNames(body)]).toEqual(['guards'])
  })

  it('a NAMELESS job is not given a name by a split-dash step', () => {
    const body = NAMELESS('    steps:\n      -\n        name: Static guards\n        run: echo hi\n')
    expect([...reportedCheckNames(body)]).toEqual(['guards'])
  })

  it('a NAMELESS job is not given a name by an `env:` or `strategy.matrix` key', () => {
    expect([...reportedCheckNames(NAMELESS('    env:\n      name: Static guards\n'))]).toEqual(['guards'])
    expect([...reportedCheckNames(NAMELESS('    strategy:\n      matrix:\n        name: Static guards\n'))]).toEqual([
      'guards',
    ])
  })

  it('a NAMELESS job is not given a name by a run: | heredoc', () => {
    const body = NAMELESS('    steps:\n      - run: |\n          cat <<YML\n          name: Static guards\n          YML\n')
    expect([...reportedCheckNames(body)]).toEqual(['guards'])
  })

  it('a decoy EARLIER in the job body does not beat the job\u2019s real name', () => {
    // YAML mapping keys are unordered, so `steps:` may legitimately precede
    // `name:`. A walker that took the first `name:` at any depth would report
    // the artifact name and miss the rename entirely.
    const body =
      'jobs:\n  guards:\n    steps:\n      - uses: actions/upload-artifact@v4\n        with:\n          name: Static guards\n    name: Renamed job\n'
    expect([...reportedCheckNames(body)]).toEqual(['Renamed job'])
  })

  it('end to end: a nameless-job decoy does NOT satisfy a registration', () => {
    const checks = [{ name: 'Static guards', workflow: '.github/workflows/static-guards.yml' }]
    const bodies = new Map([
      [
        '.github/workflows/static-guards.yml',
        'jobs:\n  guards:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/upload-artifact@v4\n        with:\n          name: Static guards\n',
      ],
    ])
    expect(orphanedRegistrations(checks, bodies)).toHaveLength(1)
  })
})

// ── CRLF ────────────────────────────────────────────────────────────────────

describe('CRLF handling', () => {
  it('a blank line inside jobs: does not truncate the job list on a CRLF file', () => {
    // Without the CRLF normalisation in stripYamlNoise a "blank" line is the
    // single character `\r`, which is neither '' nor space-indented — so the
    // jobs-block scan reads it as a return to column 0 and every job below it
    // disappears. Silently, and in the fail-open direction for Direction 3.
    const { jobs } = parseWorkflowJobs('jobs:\r\n  a:\r\n    name: One\r\n\r\n  b:\r\n    name: Two\r\n')
    expect(jobs.map((j) => j.name)).toEqual(['One', 'Two'])
  })

  it('the trigger predicate matches on a CRLF file', () => {
    // Not a normalisation: in a JavaScript regex `\r` IS a line terminator, so
    // `$` under the `m` flag matches before it. Pinned so the end anchors in
    // PULL_REQUEST_TRIGGER are not "defensively" widened to `[ \t\r]*$` on the
    // mistaken belief that they are broken here.
    expect(triggersOnPullRequest('on:\r\n  - pull_request\r\n')).toBe(true)
    expect(triggersOnPullRequest('on: pull_request\r\n')).toBe(true)
    expect(triggersOnPullRequest('on:\r\n  pull_request:\r\n')).toBe(true)
    expect(triggersOnPullRequest('on:\r\n  - pull_request_review\r\n')).toBe(false)
  })
})

// ── An unterminated quoted KEY falls through to the fail-closed report ──────

describe('malformed keys fail closed', () => {
  it('an unterminated quoted job key is reported, not silently skipped', () => {
    const { jobs, unparsed } = parseWorkflowJobs('jobs:\n  "unterminated:\n    name: Static guards\n')
    expect(jobs).toEqual([])
    expect(unparsed).toHaveLength(1)
    expect(unparsed[0]).toContain('is not a `key:` mapping')
  })
})

// ── End to end: the real guard script, all four directions wired ────────────
//
// Everything above tests the matchers module in isolation. This spawns the
// actual `scripts/check-expected-checks.mjs` against a synthetic workflow
// directory and a synthetic registry, which is the only thing that proves the
// driver still CALLS each direction. Direction 4 in particular is pure wiring:
// deleting its `problems.push(...)` line leaves every unit test above green.

// ── unregisteredJobs (Direction 5) ──────────────────────────────────────────
//
// THE HOLE THIS DIRECTION CLOSES, stated as a test: Direction 1 keys on the
// WORKFLOW, so a file with two jobs counts as covered on the strength of one
// registration. The first two cases below are the same workflow, differing only
// in whether the SECOND job is registered — Direction 1 cannot tell them apart,
// which is the whole point, and the third case pins that explicitly.

describe('unregisteredJobs', () => {
  const TWO_JOBS =
    'on:\n  pull_request:\njobs:\n' +
    '  replay:\n    name: Replay from zero\n    runs-on: ubuntu-latest\n' +
    '  sql-arms:\n    name: SQL arms\n    runs-on: ubuntu-latest\n'
  const WF = '.github/workflows/migration-replay.yml'
  const bodies = () => new Map([[WF, TWO_JOBS]])
  const both = [
    { name: 'Replay from zero', workflow: WF, paths: [] },
    { name: 'SQL arms', workflow: WF, paths: [] },
  ]
  const onlyFirst = [{ name: 'Replay from zero', workflow: WF, paths: [] }]
  const none = new Map()

  it('says nothing when every job in the workflow is registered', () => {
    expect(unregisteredJobs(bodies(), both, none, KNOWN_NON_GATES, none)).toEqual([])
  })

  it('🚨 flags the sibling job whose registration was deleted — the measured hole', () => {
    const problems = unregisteredJobs(bodies(), onlyFirst, none, KNOWN_NON_GATES, none)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('job "SQL arms"')
    expect(problems[0]).toContain('SIBLING job is')
  })

  it('CONTROL — Direction 1 calls that exact workflow covered, which is why 5 exists', () => {
    // Same inputs, the older direction: the file is registered (by its first
    // job), so it has nothing to say. If this ever starts failing, Direction 1
    // grew per-job awareness and Direction 5 may be redundant.
    expect(unregisteredWorkflows(bodies(), new Set([WF]), KNOWN_NON_GATES)).toEqual([])
  })

  it('does not flag a job excused by NON_GATING_JOBS', () => {
    const excused = new Map([['migration-replay.yml:SQL arms', 'a reason']])
    expect(unregisteredJobs(bodies(), onlyFirst, none, KNOWN_NON_GATES, excused)).toEqual([])
  })

  it('does not flag a job that is advisory', () => {
    const advisory = new Map([['SQL arms', 'a reason']])
    expect(unregisteredJobs(bodies(), onlyFirst, advisory, KNOWN_NON_GATES, none)).toEqual([])
  })

  it('🚨 a registration under a DIFFERENT workflow does not excuse a same-named job here', () => {
    // Direction 2 owns "does this registration resolve"; if a name registered
    // against another file could satisfy this direction, moving a job between
    // workflows would silently un-oblige it.
    const elsewhere = [
      { name: 'Replay from zero', workflow: WF, paths: [] },
      { name: 'SQL arms', workflow: '.github/workflows/static-guards.yml', paths: [] },
    ]
    expect(unregisteredJobs(bodies(), elsewhere, none, KNOWN_NON_GATES, none)).toHaveLength(1)
  })

  it('skips a workflow KNOWN_NON_GATES excuses whole — the file-level reason stands alone', () => {
    const bodies = new Map([['.github/workflows/e2e.yml', TWO_JOBS]])
    expect(unregisteredJobs(bodies, [], none, KNOWN_NON_GATES, none)).toEqual([])
  })

  it('skips a workflow that does not trigger on pull_request', () => {
    const bodies = new Map([
      ['.github/workflows/definer-drift.yml', 'on:\n  schedule:\n    - cron: "15 2 * * 1"\njobs:\n  drift:\n    name: Definer grant drift\n'],
    ])
    expect(unregisteredJobs(bodies, [], none, KNOWN_NON_GATES, none)).toEqual([])
  })

  it('STRUCTURE SCOPE — a `with: name:` decoy does not invent a job needing an exemption', () => {
    const decoy =
      'on:\n  pull_request:\njobs:\n  guards:\n    name: Static guards\n    steps:\n' +
      '      - uses: actions/upload-artifact@v4\n        with:\n          name: Phantom job\n'
    const bodies = new Map([['.github/workflows/static-guards.yml', decoy]])
    const reg = [{ name: 'Static guards', workflow: '.github/workflows/static-guards.yml', paths: [] }]
    expect(unregisteredJobs(bodies, reg, none, KNOWN_NON_GATES, none)).toEqual([])
  })

  it('a nameless job is identified by its `jobs:` key, matching reportedCheckNames', () => {
    const nameless = 'on:\n  pull_request:\njobs:\n  guards:\n    name: Static guards\n  tripwire:\n    uses: ./.github/workflows/broken-main-issue.yml\n'
    const bodies = new Map([['.github/workflows/static-guards.yml', nameless]])
    const reg = [{ name: 'Static guards', workflow: '.github/workflows/static-guards.yml', paths: [] }]
    const problems = unregisteredJobs(bodies, reg, none, KNOWN_NON_GATES, none)
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('job "tripwire"')
    expect(problems[0]).toContain("'static-guards.yml:tripwire'")
  })
})

// ── NON_GATING_JOBS registry (the DATA) ─────────────────────────────────────

describe('NON_GATING_JOBS registry', () => {
  it('gives every entry a reason — an unexplained exemption is the hole again', () => {
    for (const [key, reason] of NON_GATING_JOBS) {
      expect(typeof reason, key).toBe('string')
      expect((reason as string).trim().length, key).toBeGreaterThan(20)
    }
  })

  it('every key reads `<workflow filename>:<job name>`', () => {
    // migration-replay.yml:SQL arms (shard …) (2026-10-14) are the six parallel slices of the registered "SQL arms" gate: the
    // always-running aggregate job that carries the registered name needs them and fails unless all six passed.
    // migration-replay.yml:SQL arms pass lookup (2026-10-19) only decides whether a shard may SKIP (a proof found in GitHub's
    // record of an earlier green shard); failed or skipped it means "no proof" and the shards run in full under "SQL arms".
    // checks.yml:${{ matrix.check }} (2026-11-03, three legs since 2026-11-04) is the SQL arms shard shape again: the Vitest shards and the tsc + lints leg are covered by the
    // registered aggregate "Typecheck + Vitest", which needs them and fails unless both succeeded (expected-checks-always-docs-only.test.ts pins it).
    for (const key of NON_GATING_JOBS.keys()) {
      expect(key, key).toMatch(/^[\w.-]+\.ya?ml:.+$/)
    }
  })

  it('stays narrow — it excuses tripwires and the pipeline-guards producer, never a real verdict job', () => {
    // A guard job smuggled in here stops gating with nothing to show for it.
    // pipeline-guards.yml:pipeline-guards is the one entry that is neither: it is
    // the PRODUCER of two registered gates (the commit statuses), not a verdict of
    // its own. Pinned by exact key so a second "producer" has to be argued for here.
    // datetime-webkit.yml:decide and :WebKit date+time parity (macOS) (2026-10-09) are the two PARTS of the registered
    // "WebKit date+time parity" gate that may legitimately be skipped; the verdict is the always-running reporter job
    // that carries the registered name (webkit-parity-needed.test.ts pins that structure), so neither is a verdict job.
    // migration-replay.yml:clear (2026-10-13) is the green half of that workflow's tripwire (closes the issue it filed): a job
    // rather than a step only because two guard jobs share the one issue and the routed ones cannot hold `issues: write`.
    // queue-gate.yml:decide/replay/embed/webkit/e2e (2026-11) are the legs of the registered `Queue gate` aggregator (its `needs`).
    for (const key of NON_GATING_JOBS.keys()) {
      expect(key, key).toMatch(
        /(:tripwire|^pipeline-guards\.yml:pipeline-guards|^migration-replay\.yml:clear|^checks\.yml:\$\{\{ matrix\.check \}\}|^migration-replay\.yml:SQL arms \(shard \$\{\{ matrix\.shard \}\}\/8\)|^migration-replay\.yml:SQL arms pass lookup|^datetime-webkit\.yml:(decide|WebKit date\+time parity \(macOS\))|^queue-gate\.yml:(decide|replay|embed|webkit|e2e))$/,
      )
    }
  })
})

// ── nonGatingJobProblems (Direction 6) ──────────────────────────────────────

describe('nonGatingJobProblems', () => {
  const WF = '.github/workflows/checks.yml'
  const BODY =
    'on:\n  pull_request:\njobs:\n  checks:\n    name: Typecheck + Vitest\n  tripwire:\n    uses: ./x.yml\n'
  const bodies = () => new Map([[WF, BODY]])
  const DIR = '.github/workflows'

  it('says nothing about a healthy entry', () => {
    const list = new Map([['checks.yml:tripwire', 'runs only on failure against main']])
    expect(nonGatingJobProblems(list, bodies(), [], KNOWN_NON_GATES, DIR)).toEqual([])
  })

  it('flags an entry with no reason', () => {
    const list = new Map([['checks.yml:tripwire', '   ']])
    const problems = nonGatingJobProblems(list, bodies(), [], KNOWN_NON_GATES, DIR)
    expect(problems.some((p) => p.includes('has no reason'))).toBe(true)
  })

  it('flags a malformed key with no colon', () => {
    const list = new Map([['checks.yml tripwire', 'a reason']])
    expect(nonGatingJobProblems(list, bodies(), [], KNOWN_NON_GATES, DIR)[0]).toContain('malformed')
  })

  it('flags an entry whose workflow does not exist', () => {
    const list = new Map([['ghost.yml:tripwire', 'a reason']])
    expect(nonGatingJobProblems(list, bodies(), [], KNOWN_NON_GATES, DIR)[0]).toContain('does not exist')
  })

  it('🚨 flags an entry naming a job the workflow does not define — the RENAME case', () => {
    // The dangerous half: after a rename the old key silently excuses nothing
    // AND the new name is unexcused, so Direction 5 is about to demand it.
    const list = new Map([['checks.yml:tripwyre', 'a reason']])
    expect(nonGatingJobProblems(list, bodies(), [], KNOWN_NON_GATES, DIR)[0]).toContain('does not define')
  })

  it('flags an entry that contradicts a registration', () => {
    const list = new Map([['checks.yml:Typecheck + Vitest', 'a reason']])
    const registered = [{ name: 'Typecheck + Vitest', workflow: WF, paths: [] }]
    expect(nonGatingJobProblems(list, bodies(), registered, KNOWN_NON_GATES, DIR)[0]).toContain(
      'EXPECTED_CHECKS also registers',
    )
  })

  it('flags an entry in a file KNOWN_NON_GATES already excuses whole', () => {
    const bodies = new Map([['.github/workflows/e2e.yml', BODY]])
    const list = new Map([['e2e.yml:tripwire', 'a reason']])
    expect(nonGatingJobProblems(list, bodies, [], KNOWN_NON_GATES, DIR)[0]).toContain('excuses')
  })

  it('flags an entry in a workflow that never triggers on pull_request', () => {
    const scheduled = 'on:\n  schedule:\n    - cron: "0 0 * * *"\njobs:\n  tripwire:\n    uses: ./x.yml\n'
    const bodies = new Map([['.github/workflows/definer-drift.yml', scheduled]])
    const list = new Map([['definer-drift.yml:tripwire', 'a reason']])
    expect(nonGatingJobProblems(list, bodies, [], KNOWN_NON_GATES, DIR)[0]).toContain(
      'does not trigger on',
    )
  })

  it('the three REAL entries are all healthy against the real workflows', () => {
    // The unit cases above run on fixtures; this one runs the shipped list
    // against the shipped .github/workflows, so an entry that rots in a future
    // PR reds here as well as in lint:checks.
    const real = new Map(
      readdirSync(DIR)
        .filter((f) => /\.ya?ml$/.test(f))
        .map((f) => [`${DIR}/${f}`, readFileSync(`${DIR}/${f}`, 'utf-8')] as const),
    )
    expect(nonGatingJobProblems(NON_GATING_JOBS, real, EXPECTED_CHECKS, KNOWN_NON_GATES, DIR)).toEqual([])
  })
})

describe('check-expected-checks.mjs end to end', () => {
  function runGuard(
    workflows: Record<string, string>,
    expected: unknown[] = [],
    advisory: unknown[] = [],
    nonGating: unknown[] = [],
  ) {
    const dir = mkdtempSync(join(tmpdir(), 'lint-checks-e2e-'))
    try {
      mkdirSync(join(dir, 'scripts', 'lib'), { recursive: true })
      mkdirSync(join(dir, '.github', 'workflows'), { recursive: true })
      const repo = process.cwd()
      copyFileSync(join(repo, 'scripts/check-expected-checks.mjs'), join(dir, 'scripts/check-expected-checks.mjs'))
      copyFileSync(
        join(repo, 'scripts/lib/expected-checks-matchers.mjs'),
        join(dir, 'scripts/lib/expected-checks-matchers.mjs'),
      )
      writeFileSync(
        join(dir, 'scripts/lib/expected-checks.mjs'),
        `export const EXPECTED_CHECKS = ${JSON.stringify(expected)}\n` +
          `export const ADVISORY_CHECKS = new Map(${JSON.stringify(advisory)})\n` +
          `export const NON_GATING_JOBS = new Map(${JSON.stringify(nonGating)})\n`,
      )
      for (const [file, body] of Object.entries(workflows)) writeFileSync(join(dir, '.github/workflows', file), body)
      const r = spawnSync(process.execPath, ['scripts/check-expected-checks.mjs'], { cwd: dir, encoding: 'utf-8' })
      return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  const GATE = [{ name: 'Static guards', workflow: '.github/workflows/static-guards.yml', when: 'always' }]
  const HEALTHY = 'on:\n  pull_request:\njobs:\n  guards:\n    name: Static guards\n    runs-on: ubuntu-latest\n'

  it('exits 0 on a healthy registry', () => {
    const r = runGuard({ 'static-guards.yml': HEALTHY }, GATE)
    expect(r.out).toContain('check-expected-checks: OK')
    expect(r.code).toBe(0)
  })

  it('Direction 1: fails on an unregistered PR-triggering workflow', () => {
    const r = runGuard({ 'static-guards.yml': HEALTHY, 'new-guard.yml': HEALTHY }, GATE)
    expect(r.code).toBe(1)
    expect(r.out).toContain('new-guard.yml: triggers on pull_request but is not registered')
  })

  it('Direction 2: fails on a renamed job, even with a heredoc decoy', () => {
    const renamed =
      'on:\n  pull_request:\njobs:\n  guards:\n    name: Renamed job\n    runs-on: ubuntu-latest\n' +
      '    steps:\n      - run: |\n          name: Static guards\n'
    const r = runGuard({ 'static-guards.yml': renamed }, GATE)
    expect(r.code).toBe(1)
    expect(r.out).toContain('no job with `name: Static guards`')
  })

  it('Direction 3: fails on an advisory entry naming a job nothing defines', () => {
    const r = runGuard({ 'static-guards.yml': HEALTHY }, GATE, [['ghost', 'a reason']])
    expect(r.code).toBe(1)
    expect(r.out).toContain('ADVISORY_CHECKS names "ghost"')
  })

  it('Direction 4: fails on a workflow whose jobs: block cannot be parsed', () => {
    // Pure wiring — every unit test above stays green if this push is deleted.
    const r = runGuard({ 'static-guards.yml': HEALTHY, 'weird.yml': 'on:\n  push:\njobs: { a: { name: X } }\n' }, GATE)
    expect(r.code).toBe(1)
    expect(r.out).toContain('flow-style jobs map is not parsed')
  })

  it('Direction 5: fails on an unregistered SIBLING job in a registered workflow', () => {
    // Pure wiring, and the headline case: the workflow IS registered, so
    // Direction 1 passes; only Direction 5 has anything to say.
    const twoJobs =
      'on:\n  pull_request:\njobs:\n  guards:\n    name: Static guards\n    runs-on: ubuntu-latest\n' +
      '  extra:\n    name: Second gate\n    runs-on: ubuntu-latest\n'
    const r = runGuard({ 'static-guards.yml': twoJobs }, GATE)
    expect(r.code).toBe(1)
    expect(r.out).toContain('job "Second gate" is not registered')
  })

  it('Direction 5: passes once that sibling is excused in NON_GATING_JOBS', () => {
    const twoJobs =
      'on:\n  pull_request:\njobs:\n  guards:\n    name: Static guards\n    runs-on: ubuntu-latest\n' +
      '  extra:\n    name: Second gate\n    runs-on: ubuntu-latest\n'
    const r = runGuard({ 'static-guards.yml': twoJobs }, GATE, [], [
      ['static-guards.yml:Second gate', 'fixture — excused on purpose'],
    ])
    expect(r.out).toContain('check-expected-checks: OK')
    expect(r.code).toBe(0)
  })

  it('Direction 6: fails on an exemption naming a job nothing defines', () => {
    const r = runGuard({ 'static-guards.yml': HEALTHY }, GATE, [], [['static-guards.yml:ghost', 'a reason']])
    expect(r.code).toBe(1)
    expect(r.out).toContain('does not define')
  })

  it('Direction 7: fails on a registry paths list that drifted from the workflow', () => {
    const body = 'on:\n  pull_request:\n    paths:\n      - "b/**"\njobs:\n  guards:\n    name: Static guards\n    runs-on: ubuntu-latest\n'
    const drifted = [{ name: 'Static guards', workflow: '.github/workflows/static-guards.yml', paths: ['a/**'] }]
    const r = runGuard({ 'static-guards.yml': body }, drifted)
    expect(r.code).toBe(1)
    expect(r.out).toContain('b/**')
    const clean = [{ name: 'Static guards', workflow: '.github/workflows/static-guards.yml', paths: ['b/**'] }]
    expect(runGuard({ 'static-guards.yml': body }, clean).code).toBe(0)
  })

  it('Direction 4: fails on a workflow with no jobs: block at all', () => {
    const r = runGuard({ 'static-guards.yml': HEALTHY, 'headless.yml': 'on:\n  push:\n' }, GATE)
    expect(r.code).toBe(1)
    expect(r.out).toContain('no top-level `jobs:` block found')
  })
})

// ── Direction 7: workflow `paths:` drift (parseTriggerPaths / pathDriftProblems) ──

const wf = (pr: string[], push?: string[]) =>
  [
    'name: x',
    'on:',
    ...(push ? ['  push:', '    branches: [main]', '    paths:', ...push.map((p) => `      - '${p}' # c`)] : []),
    '  pull_request:',
    '    types: [opened]',
    '    # note',
    '    paths:',
    ...pr.map((p) => `      - "${p}"`),
    'jobs:',
    '  a:',
    '    name: A',
    '    runs-on: ubuntu-latest',
  ].join('\n')

describe('parseTriggerPaths', () => {
  it('reads push + pull_request lists, quotes and comments stripped', () => {
    expect(parseTriggerPaths(wf(['app/**', 'x.yml'], ['app/**']))).toEqual({
      ok: true,
      triggers: { push: ['app/**'], pull_request: ['app/**', 'x.yml'] },
    })
  })
  it('reads bare scalars', () => {
    const body = 'on:\n  pull_request:\n    paths:\n      - app/**\n      - lib/**\njobs:\n'
    expect(parseTriggerPaths(body)).toEqual({ ok: true, triggers: { pull_request: ['app/**', 'lib/**'] } })
  })
  it('skips a sibling key and its deeper children (branches list, types)', () => {
    const body =
      "on:\n  push:\n    branches:\n      - main\n      - 'release/**'\n    paths:\n      - 'a/**'\n    tags: [v1]\njobs:\n"
    expect(parseTriggerPaths(body)).toEqual({ ok: true, triggers: { push: ['a/**'] } })
  })
  it.each([
    ['flow sequence', "on:\n  pull_request:\n    paths: ['app/**']\njobs:\n"],
    ['anchor', "on:\n  pull_request:\n    paths: &p\n      - 'app/**'\njobs:\n"],
    ['alias', 'on:\n  push:\n    paths: *p\njobs:\n'],
    ['alias item', "on:\n  push:\n    paths:\n      - *p\njobs:\n"],
    ['paths-ignore', "on:\n  pull_request:\n    paths-ignore:\n      - 'docs/**'\njobs:\n"],
    ['wrong indent', "on:\n  pull_request:\n    paths:\n        - 'app/**'\njobs:\n"],
    ['tab', "on:\n  pull_request:\n    paths:\n\t- 'app/**'\njobs:\n"],
    ['empty list', 'on:\n  pull_request:\n    paths:\n  workflow_dispatch:\njobs:\n'],
    ['quoted trigger key', "on:\n  \"pull_request\":\n    paths:\n      - 'app/**'\njobs:\n"],
    ['block scalar item', 'on:\n  pull_request:\n    paths:\n      - |\n        app/**\njobs:\n'],
    ['block scalar value', 'on:\n  pull_request:\n    paths: |\n      app/**\njobs:\n'],
    ['inline on: with paths elsewhere', "on: pull_request\npaths: ['a']\njobs:\n"],
    ['flow-mapping on:', "on: { pull_request: { paths: ['a/**'] } }\njobs:\n"],
    ['duplicate paths key', "on:\n  push:\n    paths:\n      - 'a'\n    paths:\n      - 'b'\njobs:\n"],
  ])('refuses (fails closed on) %s', (_n, body) => {
    expect(parseTriggerPaths(body).ok).toBe(false)
  })
  it('a workflow with no paths anywhere parses to no lists', () => {
    expect(parseTriggerPaths('on:\n  pull_request:\n    types: [opened]\njobs:\n')).toEqual({ ok: true, triggers: {} })
  })
  it('inline on: with no paths anywhere is fine (nothing to mirror)', () => {
    expect(parseTriggerPaths('on: [push, pull_request]\njobs:\n')).toEqual({ ok: true, triggers: {} })
  })

  it('reads a CRLF workflow exactly like an LF one', () => {
    const lf = wf(['app/**', 'x.yml'], ['app/**'])
    expect(parseTriggerPaths(lf.replace(/\n/g, '\r\n'))).toEqual(parseTriggerPaths(lf))
    expect(parseTriggerPaths(lf.replace(/\n/g, '\r\n'))).toEqual({
      ok: true,
      triggers: { push: ['app/**'], pull_request: ['app/**', 'x.yml'] },
    })
  })

  it('accepts a sibling key whose items sit at the key indent (types:\\n    - opened)', () => {
    const body = "on:\n  pull_request:\n    types:\n    - opened\n    - synchronize\n    paths:\n      - 'a/**'\njobs:\n"
    expect(parseTriggerPaths(body)).toEqual({ ok: true, triggers: { pull_request: ['a/**'] } })
  })
})

// Valid GitHub YAML whose `paths:` the strict reader cannot see must be REFUSED,
// never read as "no paths" (ok:true, triggers {}) — that is the one place a
// reader here must not fail open. Each row names the branch that owns it.
describe('parseTriggerPaths — refuses every unconsumed paths shape', () => {
  it.each([
    // Catch-all over the whole `on:` block span.
    ['4-space style', "on:\n    pull_request:\n        paths:\n            - 'a/**'\njobs:\n", /first line under `on:`.*4-space/],
    ['3-space style', "on:\n   pull_request:\n      paths:\n         - 'a/**'\njobs:\n", /first line under `on:`.*3-space/],
    ['4-space style, no paths anywhere', 'on:\n    pull_request:\n        branches: [main]\njobs:\n', /first line under `on:`/],
    [
      'paths at 6 under a 2-space trigger',
      "on:\n  pull_request:\n      paths:\n          - 'a/**'\njobs:\n",
      /`paths` key the reader did not consume/,
    ],
    [
      'quoted paths key at 6 under a 2-space trigger',
      "on:\n  pull_request:\n      \"paths\":\n          - 'a/**'\njobs:\n",
      /`paths` key the reader did not consume/,
    ],
    [
      'paths-ignore at 6 under a 2-space trigger',
      "on:\n  pull_request:\n      paths-ignore:\n          - 'a/**'\njobs:\n",
      /`paths-ignore` key the reader did not consume/,
    ],
    [
      'paths inside a sibling key item (- paths: …)',
      "on:\n  pull_request:\n    types:\n    - paths: x\njobs:\n",
      /`paths` key the reader did not consume/,
    ],
    [
      'flow mapping with } at column 0',
      "on:\n  pull_request: {\n    paths: ['a/**']\n}\njobs:\n",
      /./,
    ],
    ['column-0 } inside the block', 'on:\n  pull_request:\n    branches: [main]\n}\njobs:\n', /column-0 line `\}`/],
    ['column-0 ] inside the block', 'on:\n  pull_request:\n    branches: [main]\n]\njobs:\n', /column-0 line `\]`/],
    ['column-0 - inside the block', 'on:\n  pull_request:\n    branches: [main]\n- x\njobs:\n', /column-0 line `- x`/],
    [
      'multi-line flow value on a trigger',
      'on:\n  pull_request: {\n    branches: [main]\n  }\njobs:\n',
      /multi-line flow/,
    ],
    ['merge key at indent 2', "x: &t\n  pull_request:\n    paths:\n      - a\non:\n  <<: *t\n", /YAML merge key/],
    [
      'merge key under a trigger we do not read',
      'on:\n  workflow_dispatch:\n    <<: *t\njobs:\n',
      /YAML merge key/,
    ],
    [
      'merge key under a trigger we read',
      "on:\n  pull_request:\n    <<: *x\n    paths:\n      - a\njobs:\n",
      /YAML merge key/,
    ],
    // Previously untested branches.
    [
      'second on:',
      'on:\n  push:\nname: x\non:\n  pull_request:\n    paths:\n      - a\n',
      /more than one top-level `on:`/,
    ],
    ['"on": quoted, with paths', "\"on\":\n  pull_request:\n    paths:\n      - 'a/**'\njobs:\n", /no top-level `on:` key/],
    ['true: key, with paths', "true:\n  pull_request:\n    paths:\n      - 'a/**'\njobs:\n", /no top-level `on:` key/],
    [
      '1-space indent after a valid first line',
      "on:\n  push:\n    branches: [main]\n pull_request:\n   paths:\n     - a\njobs:\n",
      /1-space indent/,
    ],
    ['3-space indent under a trigger', "on:\n  pull_request:\n   paths:\n      - 'a/**'\njobs:\n", /3-space indent/],
    [
      'quoted paths key',
      "on:\n  pull_request:\n    \"paths\":\n      - 'a/**'\njobs:\n",
      /quoted `paths` key/,
    ],
    [
      'duplicate pull_request trigger',
      'on:\n  pull_request:\n    paths:\n      - a\n  pull_request:\n    paths:\n      - b\njobs:\n',
      /duplicate `pull_request:` trigger/,
    ],
    ['anchor on a trigger', 'on:\n  pull_request: &a\n    paths:\n      - a\njobs:\n', /anchor or alias on `pull_request:`/],
    ['alias on a trigger', 'on:\n  pull_request: *a\njobs:\n', /anchor or alias on `pull_request:`/],
    ['item starting with {', 'on:\n  pull_request:\n    paths:\n      - {a: b}\njobs:\n', /anchor, alias or flow value/],
    ['item starting with [', 'on:\n  pull_request:\n    paths:\n      - [a]\njobs:\n', /anchor, alias or flow value/],
    ['mapping-looking item', 'on:\n  pull_request:\n    paths:\n      - a: b\njobs:\n', /looks like a mapping/],
    ['unterminated quote item', "on:\n  pull_request:\n    paths:\n      - 'a/**\njobs:\n", /unterminated/],
    // Reason text.
    [
      'paths item at key indent',
      "on:\n  pull_request:\n    paths:\n    - 'a/**'\njobs:\n",
      /sequence item at key indent; indent items by 2/,
    ],
    [
      "paths item at key indent holding 'a: b'",
      "on:\n  pull_request:\n    paths:\n    - 'a: b'\njobs:\n",
      /sequence item at key indent; indent items by 2/,
    ],
  ])('refuses %s', (_n, body, reason) => {
    const r = parseTriggerPaths(body as string)
    expect(r.ok).toBe(false)
    expect((r as { reason: string }).reason).toMatch(reason as RegExp)
  })

  it('still accepts a trigger we do not read carrying its own paths (pull_request_target)', () => {
    const body =
      "on:\n  pull_request_target:\n    paths:\n      - 'x'\n  pull_request:\n    paths:\n      - 'a'\njobs:\n"
    expect(parseTriggerPaths(body)).toEqual({ ok: true, triggers: { pull_request: ['a'] } })
  })
})

describe('listRootTsFiles', () => {
  const gitOk = () => 'a.ts\nsub/b.ts\nc.ts\n'
  const dir = () => ['d.ts', 'e.json', 'f.ts']
  const err = (props: Record<string, unknown>, message = 'Command failed') => Object.assign(new Error(message), props)
  it('uses git ls-files output, root-level only', () => {
    expect(listRootTsFiles(gitOk, dir)).toEqual(['a.ts', 'c.ts'])
  })
  it('falls back to the directory listing when git is missing (ENOENT)', () => {
    expect(listRootTsFiles(() => { throw err({ code: 'ENOENT' }) }, dir)).toEqual(['d.ts', 'f.ts'])
  })
  it('falls back to the directory listing outside a git work tree', () => {
    const outside = () => { throw err({ status: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git\n' }) }
    expect(listRootTsFiles(outside, dir)).toEqual(['d.ts', 'f.ts'])
  })
  it('also recognises the phrase in the error message', () => {
    expect(listRootTsFiles(() => { throw err({}, 'Command failed: git\nfatal: not a git repository') }, dir)).toEqual(['d.ts', 'f.ts'])
  })
  it.each([
    ['a git failure that is not "not a repository"', err({ status: 128, stderr: 'fatal: detected dubious ownership' })],
    ['a permission error', err({ code: 'EACCES' })],
    ['an unexpected non-zero exit', err({ status: 1, stderr: '' })],
  ])('rethrows %s instead of silently listing the cwd', (_n, e) => {
    expect(() => listRootTsFiles(() => { throw e }, dir)).toThrow(e)
  })
})

describe('pathDriftProblems', () => {
  const files = (body: string) => new Map([['.github/workflows/x.yml', body]])
  const check = (paths: string[]) => [{ name: 'X', workflow: '.github/workflows/x.yml', paths }]
  it('is clean when the lists match (order-insensitive)', () => {
    expect(pathDriftProblems(check(['b/**', 'a/**']), files(wf(['a/**', 'b/**'])), [])).toEqual([])
  })
  it('reports an entry only the workflow has, and one only the registry has', () => {
    const p = pathDriftProblems(check(['a/**', 'reg-only.json']), files(wf(['a/**', 'wf-only/**'])), [])
    expect(p.join('\n')).toMatch(/wf-only\/\*\*/)
    expect(p.join('\n')).toMatch(/reg-only\.json/)
  })
  it('expands *.ts to the root .ts files and absorbs covered literals', () => {
    const body = wf(['app/**', '*.ts', 'vitest.config.ts'])
    const root = ['middleware.ts', 'vitest.config.ts']
    expect(pathDriftProblems(check(['app/**', 'middleware.ts', 'vitest.config.ts']), files(body), root)).toEqual([])
    expect(pathDriftProblems(check(['app/**', 'vitest.config.ts']), files(body), root).join()).toMatch(/middleware\.ts/)
  })
  it('reports push vs pull_request drift inside one workflow', () => {
    expect(pathDriftProblems(check(['a/**']), files(wf(['a/**'], ['a/**', 'b/**'])), []).join()).toMatch(/push.*b\/\*\*/)
  })
  it('reports push drift once even when two checks share the workflow', () => {
    const two = [
      { name: 'X', workflow: '.github/workflows/x.yml', paths: ['a/**'] },
      { name: 'Y', workflow: '.github/workflows/x.yml', paths: ['a/**'] },
    ]
    const p = pathDriftProblems(two, files(wf(['a/**'], ['a/**', 'b/**'])), [])
    expect(p.filter((m) => /push/.test(m)).length).toBe(1)
  })
  it('compares each check on its own when two share a workflow', () => {
    const two = [
      { name: 'X', workflow: '.github/workflows/x.yml', paths: ['a/**'] },
      { name: 'Y', workflow: '.github/workflows/x.yml', paths: ['a/**', 'y-only.json'] },
    ]
    const p = pathDriftProblems(two, files(wf(['a/**'])), [])
    expect(p.length).toBe(1)
    expect(p[0]).toMatch(/"Y"/)
    expect(p[0]).toMatch(/y-only\.json/)
  })
  it('turns a parse refusal into a problem, never a pass', () => {
    const p = pathDriftProblems(check(['a/**']), files("on:\n  pull_request:\n    paths: ['a/**']\njobs:\n"), [])
    expect(p.length).toBe(1)
    expect(p[0]).toMatch(/cannot read/)
  })
  it('flags registry paths for a workflow that runs on every PR', () => {
    expect(pathDriftProblems(check(['a/**']), files('on:\n  pull_request:\njobs:\n'), []).join()).toMatch(/workflow runs on every PR but the registry only obliges the listed paths/)
  })
  it('leaves a missing workflow to Direction 2 (no problem here)', () => {
    expect(pathDriftProblems(check(['a/**']), new Map(), [])).toEqual([])
  })
  it('REAL REPO: every registered paths list matches its workflow (push and pull_request)', () => {
    const dir = '.github/workflows'
    const bodies = new Map(
      readdirSync(dir)
        .filter((f) => /\.ya?ml$/.test(f))
        .map((f) => [`${dir}/${f}`, readFileSync(`${dir}/${f}`, 'utf-8')] as [string, string]),
    )
    const rootTs = execFileSync('git', ['ls-files', '*.ts'], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .filter((f) => f && !f.includes('/'))
    expect(pathDriftProblems(EXPECTED_CHECKS, bodies, rootTs)).toEqual([])
  })
})
