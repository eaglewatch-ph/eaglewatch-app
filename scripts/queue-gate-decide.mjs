#!/usr/bin/env node
// scripts/queue-gate-decide.mjs — which gated checks a merge-queue commit owes (the `decide` job of
// .github/workflows/queue-gate.yml).
//
// TRUSTED CODE. On `merge_group` the workflow runs THIS file from a sparse checkout of the DEFAULT BRANCH, never from
// the queue commit Q: a queued PR must not be able to rewrite the rule that decides whether its own gated jobs run.
// Only `ci-changed-files.mjs --git BASE HEAD` looks at Q, and only as data (a list of paths).
//
// The rule (one function, unit-tested in scripts/__tests__/queue-gate-decide.test.ts):
//   replay  <= `Replay from zero` or `SQL arms` is owed for the changed paths (scripts/lib/expected-checks.mjs expectedFor)
//   embed   <= `Embed probe` is owed
//   webkit  <= `WebKit date+time parity` is owed
//   e2e     <= any member PR carries `run-e2e`, OR the members could not be read. LABEL ONLY (owner decision 2026-11-09):
//              path-based E2E would let one stale test on main knock every group out of the queue.
//   '__ALL__' (an unreadable or truncated changed-file list) => replay, embed and webkit are all owed. Fail closed.
//
// CLI (all input through the environment, never interpolated into a shell line):
//   MODE            merge_group | acceptance
//   BASE, HEAD      the two shas to diff (merge_group.base_sha / head_sha, or the acceptance inputs)
//   MEMBERS         acceptance only: JSON [{ pr, head }] (may be empty)
//   E2E             acceptance only: 'true' to run e2e
//   FORCE_ALL       acceptance only: 'true' => replay, embed, webkit whatever the diff (ignored on merge_group)
//   REPO, DEFAULT_BRANCH, QUEUE_SHA, QUEUE_REF   merge_group: the manifest inputs
//   GITHUB_OUTPUT   the step outputs file: replay, embed, webkit, e2e, members (JSON [{ pr, head, commit }] on merge_group, where
//                   `commit` is the entry's queue commit the end-of-run member check needs; '' when unreadable)
//   GH_TOKEN        for `gh api`
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expectedFor } from './lib/expected-checks.mjs'

export const ALL = '__ALL__'
export const E2E_LABEL = 'run-e2e'

/**
 * @param {{ files: string[] | '__ALL__', memberLabels: string[][] | null }} input
 *   `files`: the changed paths (a renamed file lists both), or '__ALL__'. Anything that is not an array of strings is
 *   read as '__ALL__'. `memberLabels`: one label list per member PR, or null when the members could not be read.
 * @returns {{ replay: boolean, embed: boolean, webkit: boolean, e2e: boolean }}
 */
export function decideQueueGate({ files, memberLabels }) {
  const unknown = !Array.isArray(files) || files.some((f) => typeof f !== 'string') || files.includes(ALL)
  const owed = unknown ? null : new Set(expectedFor(files).map((c) => c.name))
  const needs = (...names) => unknown || names.some((n) => owed.has(n))
  const labelled =
    Array.isArray(memberLabels) &&
    memberLabels.some((labels) => Array.isArray(labels) && labels.some((l) => String(l).toLowerCase() === E2E_LABEL))
  return {
    replay: needs('Replay from zero', 'SQL arms'),
    embed: needs('Embed probe'),
    webkit: needs('WebKit date+time parity'),
    // Members unreadable (null / not an array) => run it: "unknown" never reads as "nothing to test".
    e2e: !Array.isArray(memberLabels) || labelled,
  }
}

/**
 * The whole decision with its I/O injected, so it is testable without git or GitHub.
 * @param {object} p
 * @param {'merge_group' | 'acceptance'} p.mode
 * @param {() => string[] | '__ALL__'} p.changedFiles   the diff BASE..HEAD (already fail-closed)
 * @param {() => { ok: boolean, members?: { pr: number, head: string }[], reason?: string }} p.members   merge_group only
 * @param {(pr: number) => string[] | null} p.labelsOf   a PR's labels, null when unreadable
 * @param {{ members?: { pr: number, head: string }[], e2e?: boolean, forceAll?: boolean }} [p.acceptance]
 */
export function runQueueGateDecide({ mode, changedFiles, members, labelsOf, acceptance = {} }) {
  if (mode === 'acceptance') {
    const list = Array.isArray(acceptance.members) ? acceptance.members : []
    // Acceptance takes its e2e choice from the dispatch input (its labels are not a real PR's); a label list is
    // synthesised so the same pure rule decides.
    const decision = decideQueueGate({
      files: acceptance.forceAll ? ALL : changedFiles(),
      memberLabels: [acceptance.e2e ? [E2E_LABEL] : []],
    })
    return { decision, members: list }
  }
  if (mode !== 'merge_group') throw new Error(`unknown mode "${mode}" (merge_group | acceptance)`)
  const got = members()
  let memberLabels = null
  if (got.ok && Array.isArray(got.members) && got.members.length > 0) {
    const all = got.members.map((m) => labelsOf(m.pr))
    memberLabels = all.some((l) => l === null) ? null : all
  }
  return {
    decision: decideQueueGate({ files: changedFiles(), memberLabels }),
    members: got.ok && Array.isArray(got.members) ? got.members : null,
    reason: got.ok ? undefined : got.reason,
  }
}

// ── CLI plumbing ────────────────────────────────────────────────────────────────────────────────────────────────

function gh(args) {
  const r = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return { ok: r.status === 0 && !r.error, out: r.stdout ?? '', err: (r.stderr ?? '') + (r.error ? String(r.error.message) : '') }
}

/** `read(apiPath, jq) -> text`, throwing on failure: the shape the vendored queue-members module wants. */
function ghRead(apiPath, jq) {
  const r = gh(['api', apiPath, '--jq', jq])
  if (!r.ok) throw new Error(r.err.trim() || 'gh api failed')
  return r.out
}

/** `graphql(query, variables) -> reply`, throwing on failure. */
function ghGraphql(query, variables) {
  const args = ['api', 'graphql', '-f', `query=${query}`]
  for (const [k, v] of Object.entries(variables)) args.push('-f', `${k}=${v}`)
  const r = gh(args)
  if (!r.ok) throw new Error(r.err.trim() || 'gh graphql failed')
  return JSON.parse(r.out)
}

/** The changed paths BASE..HEAD from ci-changed-files.mjs --git; any failure or an '__ALL__' line => '__ALL__'. */
function changedFilesViaGit(base, head) {
  const script = join(dirname(fileURLToPath(import.meta.url)), 'ci-changed-files.mjs')
  const r = spawnSync('node', [script, '--git', base, head], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (r.error || r.status !== 0) return ALL
  const lines = String(r.stdout ?? '').split('\n').map((l) => l.trim()).filter(Boolean)
  return lines.includes(ALL) ? ALL : lines
}

function labelsOfPr(repo, pr) {
  const r = gh(['api', `repos/${repo}/issues/${pr}`, '--jq', '[.labels[].name]'])
  if (!r.ok) return null
  try {
    const labels = JSON.parse(r.out)
    return Array.isArray(labels) ? labels : null
  } catch {
    return null
  }
}

function parseMembers(text) {
  const parsed = JSON.parse(text || '[]')
  if (!Array.isArray(parsed)) throw new Error('MEMBERS must be a JSON array')
  return parsed.map((m) => {
    if (!Number.isInteger(m?.pr) || !/^[0-9a-f]{40}$/.test(String(m?.head ?? ''))) throw new Error('MEMBERS entries need an integer pr and a 40-hex head')
    return { pr: m.pr, head: m.head }
  })
}

async function main(env = process.env) {
  const mode = String(env.MODE ?? '')
  const base = String(env.BASE ?? '')
  const head = String(env.HEAD ?? '')
  const repo = String(env.REPO ?? '')
  const changedFiles = () => (base && head ? changedFilesViaGit(base, head) : ALL)
  const members = async () => {
    try {
      const { queueManifest } = await import('./pipeline/lib/queue-members.mjs')
      const got = queueManifest({
        read: ghRead,
        graphql: ghGraphql,
        repo,
        defaultBranch: String(env.DEFAULT_BRANCH ?? ''),
        queueSha: String(env.QUEUE_SHA ?? head),
        queueRef: env.QUEUE_REF || null,
      })
      return got.ok ? { ok: true, members: got.manifest.members.map((m) => ({ pr: m.pr, head: m.head, commit: m.commit })) } : { ok: false, reason: got.reason }
    } catch (err) {
      return { ok: false, reason: `the queue manifest could not be loaded (${String(err?.message ?? err).split('\n')[0]})` }
    }
  }

  let result
  if (mode === 'acceptance') {
    result = runQueueGateDecide({
      mode,
      changedFiles,
      members: () => ({ ok: true, members: [] }),
      labelsOf: () => null,
      acceptance: { members: parseMembers(String(env.MEMBERS ?? '[]')), e2e: env.E2E === 'true', forceAll: env.FORCE_ALL === 'true' },
    })
  } else {
    // queueManifest is synchronous apart from the dynamic import above; resolve it first.
    const got = await members()
    result = runQueueGateDecide({ mode, changedFiles, members: () => got, labelsOf: (pr) => labelsOfPr(repo, pr) })
  }

  const { decision } = result
  const lines = [
    `replay=${decision.replay}`,
    `embed=${decision.embed}`,
    `webkit=${decision.webkit}`,
    `e2e=${decision.e2e}`,
    // Compact JSON on one line; '' means "the members are unknown" and the gate fails on it (merge_group).
    `members=${Array.isArray(result.members) ? JSON.stringify(result.members) : ''}`,
  ]
  console.log(lines.join('\n'))
  if (result.reason) console.log(`members unreadable: ${result.reason}`)
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${lines.join('\n')}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    // Fail closed: a crash must not read as "nothing owed". The gate fails on a failed decide job.
    console.error(`queue-gate-decide: ${err?.message ?? err}`)
    process.exit(1)
  })
}
