#!/usr/bin/env node
// Static guard: every migration in supabase/migrations/ has a UNIQUE version.
//
// The supabase CLI keys `supabase_migrations.schema_migrations` on the leading
// digits before the first `_`, and applies files in filename sort order. Two
// files sharing that prefix therefore collide on `schema_migrations_pkey`
// (SQLSTATE 23505) the moment the second one is applied, which kills
// `supabase db reset` — i.e. the whole e2e replay-from-zero.
//
// That is exactly how the e2e signal died: 31 duplicated stamps accumulated
// silently over ~6 weeks because prod tracks migrations via MCP `apply_migration`
// (one at a time, never a file replay), so nothing else ever reads these
// filenames. Nobody noticed until someone went looking for the CI.
//
// This guard makes the filenames self-checking. It fails when:
//   1. two files share a version prefix (the 23505 that broke replay);
//   2. a dated migration is not a 14-digit YYYYMMDDHHMMSS stamp (split-form
//      `YYYYMMDD_HHMMSS_` collapses to one version per DAY — the earlier
//      incarnation of the same bug, see docs/agent-guide/schema.md#schema-changes--order-of-operations);
//   3. a filename has no parseable leading version at all.
//
// The historical `000_`..`045_` bootstrap/foundation prefixes are grandfathered:
// they are unique and sort ahead of every dated migration, which is where they
// belong. New migrations must use 14 digits.
//
// It also compares this branch with origin/main (a second, git-reading half;
// the checks above stay pure filename parsing):
//   4. FAIL: a migration this branch ADDS (its filename is not on origin/main)
//      has the same version as a different file on origin/main;
//   5. WARN only: an added version is lower than origin/main's newest;
//   6. WARN only: a recently updated remote-tracking branch (no network) has a
//      migration that is not on main with the same version as one we add;
//   7. FAIL: an added migration has the same version as a migration file in another
//      OPEN pull request (`gh pr list --json number,headRefName,files`). The message
//      names the PR and file and suggests the next free stamp. Whichever of the two
//      merges second would break the replay, so it is caught while the PR is reviewed.
//      Skipped with a note when gh or its token is unavailable (offline, no login);
//      in CI it runs on pull_request events only (the workflow gives the step a token),
//      and a gh failure there is a warning annotation, never a red check.
// When origin/main cannot be resolved (CI shallow checkouts, merge_group runs)
// the comparison is skipped with a note: there the tree already contains main
// and check 1 covers it. Outside CI a best-effort `git fetch origin main` runs
// first (never in CI).
//
// Usage: node scripts/check-migration-versions.mjs

import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { prFilesApiArgs } from './lib/merge-freshness.mjs'
import { analyzeFilenames, compareWithMain, compareWithOpenPrs, formatMainComparison, formatOpenPrComparison, migrationNamesOf, parseVersion } from './lib/migration-version-matchers.mjs'

const DIR = path.join(process.cwd(), 'supabase', 'migrations')
const MIGRATIONS = 'supabase/migrations/'
// One `git ls-tree` per remote branch costs ~15 ms here, and the clone holds ~2000 refs (most are merged-and-squashed leftovers), so only
// the most recently updated, not-yet-merged ones are looked at.
const MAX_BRANCHES = 60

const files = fs
  .readdirSync(DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort()

const git = (args, timeout = 10_000) =>
  execFileSync('git', args, { encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
const tryGit = (args, timeout) => {
  try {
    return git(args, timeout)
  } catch {
    return null
  }
}
const gh = (args) =>
  execFileSync('gh', args, { encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
const migrationNames = (ref) => {
  const out = tryGit(['ls-tree', '--name-only', ref, MIGRATIONS])
  if (out === null) return null
  return out
    .split('\n')
    .filter((l) => l.startsWith(MIGRATIONS) && l.endsWith('.sql'))
    .map((l) => l.slice(MIGRATIONS.length))
}

/** The comparison with origin/main: { errors, warnings, notes, added, main } (never throws; an unreadable ref just skips: main is then null). */
function compareToMain() {
  const notes = []
  if (!process.env.CI && tryGit(['rev-parse', '--git-dir']) !== null) {
    if (tryGit(['fetch', 'origin', 'main', '--quiet'], 15_000) === null) notes.push('could not fetch origin main (offline?); comparing with the local origin/main')
  }
  const main = tryGit(['rev-parse', '--verify', '--quiet', 'origin/main']) === null ? null : migrationNames('origin/main')
  if (main === null || main.length === 0) {
    notes.push('origin/main is not available here (shallow or CI checkout): skipped the comparison with main; the in-tree duplicate check above still applies')
    return { errors: [], warnings: [], notes, added: [], main: null }
  }
  const mainSet = new Set(main)
  const added = files.filter((f) => !mainSet.has(f))

  const upstream = tryGit(['rev-parse', '--symbolic-full-name', '@{u}'])?.trim()
  const refs = (
    tryGit([
      'for-each-ref', '--no-merged', 'origin/main', '--sort=-committerdate', '--format=%(refname)', 'refs/remotes/origin',
    ]) ?? ''
  )
    .split('\n')
    .filter((r) => r && r !== 'refs/remotes/origin/main' && r !== 'refs/remotes/origin/HEAD' && r !== upstream)
  const branches = {}
  if (added.length > 0) {
    for (const ref of refs.slice(0, MAX_BRANCHES)) {
      const names = migrationNames(ref)
      if (names) branches[ref.replace('refs/remotes/', '')] = names
    }
    if (refs.length > MAX_BRANCHES) notes.push(`checked the ${MAX_BRANCHES} most recently updated of ${refs.length} unmerged remote branches for the same migration version`)
  }
  return { ...formatMainComparison(compareWithMain({ added, main, branches })), notes, added, main }
}

/** The PR being checked, so it is never its own clash: { number?, headRefName? }. */
function ownPr() {
  let number
  if (process.env.GITHUB_EVENT_PATH) {
    try {
      number = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).pull_request?.number
    } catch {
      /* no event payload: fall back to the branch name */
    }
  }
  const branch = process.env.GITHUB_HEAD_REF || tryGit(['rev-parse', '--abbrev-ref', 'HEAD'])?.trim()
  return { number, headRefName: branch && branch !== 'HEAD' ? branch : undefined }
}

/**
 * Check 7: this branch's added migrations against the other open PRs' files. { errors, notes } (never throws).
 * `ctx` is compareToMain's { added, main }; main is null in a CI checkout, where the PR's own files and main's list come from gh instead.
 */
function compareToOpenPrs(ctx) {
  const ci = Boolean(process.env.CI)
  if (ci && process.env.GITHUB_EVENT_NAME !== 'pull_request') return { errors: [], notes: [] } // merge queue / main / schedule: no PR to compare
  const skipped = (why) => ({ errors: [], notes: [`${ci ? '::warning::' : ''}skipped the comparison with other open PRs' migrations: ${why}`] })
  const own = ownPr()
  if (!ci && ctx.main !== null && ctx.added.length === 0) return { errors: [], notes: [] } // nothing added: nothing to clash
  let openPrs
  try {
    openPrs = JSON.parse(gh(['pr', 'list', '--state', 'open', '--limit', '300', '--json', 'number,headRefName,files,changedFiles']))
  } catch (e) {
    return skipped(`gh pr list failed (${String(e.stderr || e.message).trim().split('\n')[0]}); run it where gh is logged in`)
  }
  // `gh pr list` lists at most the first 100 files of a PR (migrations sort late): a PR with more is re-read through the paginated files endpoint.
  const notes = []
  const repoArg = process.env.GITHUB_REPOSITORY
  for (const pr of openPrs) {
    if ((pr.files?.length ?? 0) >= (pr.changedFiles ?? 0)) continue
    try {
      const args = prFilesApiArgs(pr.number)
      if (repoArg) args[2] = args[2].replace('{owner}/{repo}', repoArg)
      pr.files = gh(args).split('\n').filter(Boolean).map((l) => ({ path: JSON.parse(l).f }))
    } catch (e) {
      notes.push(`${ci ? '::warning::' : ''}could not read all ${pr.changedFiles} files of open PR #${pr.number} (${String(e.stderr || e.message).trim().split('\n')[0]}); its migrations may be missing from the comparison`)
    }
  }
  let { added, main } = ctx
  if (main === null) {
    // CI: no origin/main in the checkout. Main's migration list comes from the API, and the PR's added files are its migration files not on main.
    const repo = process.env.GITHUB_REPOSITORY
    const mine = openPrs.find((p) => own.number != null && p.number === own.number)
    if (!repo || !mine) return skipped('this PR or its repository could not be identified')
    try {
      main = gh(['api', `repos/${repo}/git/trees/main:supabase/migrations`, '--jq', '.tree[].path']).split('\n').filter((n) => n.endsWith('.sql'))
    } catch (e) {
      return skipped(`could not list main's migrations (${String(e.stderr || e.message).trim().split('\n')[0]})`)
    }
    const mainSet = new Set(main)
    added = migrationNamesOf(mine.files).filter((n) => !mainSet.has(n))
  }
  if (added.length === 0) return { errors: [], notes }
  const found = compareWithOpenPrs({ added, main, openPrs, own })
  const known = added.filter((n) => parseVersion(n) !== null).length
  return { errors: formatOpenPrComparison(found), notes: found.clashes.length === 0 ? [...notes, `checked ${known} added migration(s) against ${openPrs.length} open PR(s): no clashing version`] : notes }
}

const problems = analyzeFilenames(files)
const vsMain = compareToMain()
const vsPrs = compareToOpenPrs(vsMain)
problems.push(...vsMain.errors, ...vsPrs.errors)
for (const n of [...vsMain.notes, ...vsPrs.notes]) console.log(n.startsWith('::warning::') ? n : `note: ${n}`)
for (const w of vsMain.warnings) console.warn(w)

if (problems.length > 0) {
  console.error(`\nMigration version guard FAILED (${problems.length} problem(s)):\n`)
  for (const p of problems) console.error(`  • ${p}`)
  console.error(
    `\nWhy this matters: e2e CI rebuilds a throwaway Supabase and replays every\n` +
      `migration from zero. A duplicate version aborts that replay, so the whole\n` +
      `Playwright suite silently stops reporting. See .github/workflows/e2e.yml.\n`,
  )
  process.exit(1)
}

console.log(`✓ ${files.length} migrations, all versions unique and well-formed`)
