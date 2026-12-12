#!/usr/bin/env node
// Post-merge bypass audit: did this PR actually land green, or did someone merge
// around the gate?
//
// scripts/merge-pr.mjs refuses to merge a PR whose guards are red or never
// reported — but it is a habit, not a lock. Branch protection (live since
// 2026-10-09, enforce_admins) locks only the always-on required checks; the
// path-filtered guards cannot be required, so for those the web UI's merge
// button is still one click away and answers to nobody.
//
// This closes the honest half of that gap. It cannot prevent the bypass; it makes
// the bypass a recorded event instead of a silent one. Run from
// .github/workflows/merge-audit.yml on every merged PR, it replays the SAME
// verdict the gate would have reached (same module, so they cannot drift) and
// reports whether the merge was clean.
//
// Note this is strictly wider than the broken-main tripwire: static-guards can
// pass on main while the PR that landed never ran the replay at all. That PR is
// exactly the #735 / #751 shape, and only this audit sees it.
//
// This audit ACCUSES someone, so it holds its reads to a higher bar than it used
// to: a `gh` call that could not answer is never allowed to stand in for an
// answer. See scripts/lib/checks-read.mjs for what that cost before.
//
// Usage: node scripts/audit-merged-pr.mjs <pr-number> [--require-read]
// Writes `bypassed` / `unaudited` / `summary` / `detail` to $GITHUB_OUTPUT when set.
// Exits 0 — a bypass or an unreadable PR is reported, not thrown; the workflow decides.
// --require-read (the workflow self-test): exit 1 when the audit could not read the PR,
// so a change that blinds the audit is red on its own PR instead of silent after merge.
// The logic lives in scripts/lib/merge-audit.mjs (tested with a fake gh).
//
// A PR the merge queue merged is judged on its own queue commit (see "Queue merges" in the lib). That needs the vendored
// checkQueueVerdict + zipEntryText (scripts/pipeline/lib/guard-provenance.mjs) and a binary-safe artifact download; they are
// handed to the lib (which imports neither), so its tests inject fakes. A queue merge whose checker is missing is unaudited.

import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { runMergeAudit } from './lib/merge-audit.mjs'
import { checkQueueVerdict, zipEntryText } from './pipeline/lib/guard-provenance.mjs'

/** The artifact zip as BYTES: gh's stdout is collected as a Buffer, never decoded (a utf8 round trip corrupts a zip). */
function fetchArtifactZip({ repo, id }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo)) || !/^\d+$/.test(String(id))) throw new Error('refusing to download an artifact for a malformed repo or id')
  return execFileSync('gh', ['api', `repos/${repo}/actions/artifacts/${id}/zip`], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 })
}

function gh(args, { maxBuffer } = {}) {
  try {
    const out = execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer })
    return { ok: true, out, err: '' }
  } catch (err) {
    // stderr is kept so a skipped audit can say why. A non-zero exit
    // from `gh api` is always "could not answer" (classifyCheckRunsRead).
    return {
      ok: false,
      out: err.stdout ? String(err.stdout) : '',
      err: err.stderr ? String(err.stderr) : String(err.message ?? ''),
    }
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function setOutput(pairs) {
  const file = process.env.GITHUB_OUTPUT
  if (!file) return
  const lines = Object.entries(pairs).map(([k, v]) => {
    // Heredoc form so multi-line detail survives.
    const delim = `__EOF_${k}__`
    return `${k}<<${delim}\n${v}\n${delim}`
  })
  appendFileSync(file, lines.join('\n') + '\n')
}

const argv = process.argv.slice(2)
const requireRead = argv.includes('--require-read')
const prNumber = argv.find((a) => !a.startsWith('--'))
if (!prNumber || !/^\d+$/.test(prNumber)) {
  console.error('usage: node scripts/audit-merged-pr.mjs <pr-number> [--require-read]')
  process.exit(2)
}

const { outcome, outputs, warnings } = runMergeAudit({ prNumber, gh, sleepSync, env: process.env, queue: { checkQueueVerdict, zipEntryText, fetchArtifactZip } })
setOutput(outputs)
// A workflow annotation for each warning (a queue merge whose gating workflow YAML was the PR's own).
for (const w of warnings ?? []) console.log(`::warning title=Merge audit warning on PR #${prNumber}::${w}`)
if (outcome === 'not-merged') process.exit(2)
if (outcome === 'unaudited') {
  // A workflow annotation, so the run summary shows it without opening the log.
  console.log(`::warning title=Merge audit could not read PR #${prNumber}::${outputs.detail.split('\n').slice(-1)[0]}`)
  if (requireRead) process.exit(1)
}
