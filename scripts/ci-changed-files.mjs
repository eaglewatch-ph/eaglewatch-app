#!/usr/bin/env node
// The complete list of files a change touches, for the workflows that decide what to run from it.
//
//   node scripts/ci-changed-files.mjs --git BASE HEAD       git diff --no-renames --name-only BASE HEAD
//   node scripts/ci-changed-files.mjs --pr N                GET repos/$GITHUB_REPOSITORY/pulls/N/files, paged
//   node scripts/ci-changed-files.mjs --compare BASE HEAD   GET repos/$GITHUB_REPOSITORY/compare/BASE...HEAD
//
// It prints one path per line and ALWAYS exits 0. Anything that is not a complete, trustworthy list prints the single
// line `__ALL__` instead, and a caller must read that as "every file changed" (run everything). It never prints an
// empty list on an error: "nothing changed" is the one wrong answer, because it skips work behind a green check.
//
// WHY THREE MODES.
//   --git      what a `merge_group` run uses (queue commit against `merge_group.base_sha`): complete, no API cap, and a
//              rename lists BOTH paths (`--no-renames` shows it as a delete plus an add). A git error, a missing object
//              (e.g. the base sha could not be fetched) or a non-zero exit is `__ALL__` (Fable F12).
//   --pr       a pull_request run. The files endpoint stops at 3000 entries; reaching 3000 means the list may be
//              truncated, so `__ALL__`. A rename prints `filename` and `previous_filename`.
//   --compare  the compare endpoint lists at most 300 files; a list of 300 or more may be truncated, so `__ALL__`.
//
// The git / gh runners and the repository are injected (`deps`) so the tests drive every failure shape without a
// network; the CLI wrapper at the bottom supplies the real ones.

import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

export const ALL = '__ALL__'

/** The files endpoint of a pull request stops at 3000 entries. */
export const PR_FILES_CAP = 3000
/** The compare endpoint lists at most 300 files. */
export const COMPARE_FILES_CAP = 300
const PAGE_SIZE = 100

const defaultGit = (args) => {
  const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '' }
}
const defaultGh = (args) => {
  const r = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '' }
}

/** Dedupe, keep order. Returns ALL when a path cannot be one line of output. */
function toList(paths) {
  const seen = new Set()
  for (const p of paths) {
    if (typeof p !== 'string' || p === '' || p.includes('\n') || p.includes('\r')) return ALL
    seen.add(p)
  }
  return [...seen]
}

/** A sha or ref we will hand to git as an argument: non-empty, not option-shaped. */
const gitArg = (v) => typeof v === 'string' && v !== '' && !v.startsWith('-') && !/\s/.test(v)

/** `git diff --no-renames --name-only BASE HEAD`. A rename lists both paths. Any failure is ALL. */
export function changedFilesGit(base, head, { git = defaultGit } = {}) {
  if (!gitArg(base) || !gitArg(head)) return ALL
  try {
    // -z: NUL-separated, so a path git would quote ("core.quotePath") comes through verbatim.
    const r = git(['diff', '--no-renames', '--name-only', '-z', base, head])
    if (!r || r.status !== 0 || typeof r.stdout !== 'string') return ALL
    return toList(r.stdout.split('\0').filter((p) => p !== ''))
  } catch {
    return ALL
  }
}

function filenamesOf(rows) {
  const out = []
  for (const row of rows) {
    if (!row || typeof row !== 'object' || typeof row.filename !== 'string') return null
    out.push(row.filename)
    if (typeof row.previous_filename === 'string' && row.previous_filename !== '') out.push(row.previous_filename)
  }
  return out
}

function ghJson(gh, url) {
  const r = gh(['api', url])
  if (!r || r.status !== 0 || typeof r.stdout !== 'string') return null
  try {
    return JSON.parse(r.stdout)
  } catch {
    return null
  }
}

/** `pulls/N/files`, paged. 3000 files or any read error is ALL. */
export function changedFilesPr(pr, { gh = defaultGh, repo = process.env.GITHUB_REPOSITORY ?? '' } = {}) {
  const n = typeof pr === 'string' ? Number(pr) : pr
  if (!Number.isInteger(n) || n <= 0 || !/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) return ALL
  try {
    const rows = []
    for (let pageNo = 1; pageNo <= PR_FILES_CAP / PAGE_SIZE + 1; pageNo++) {
      const body = ghJson(gh, `repos/${repo}/pulls/${n}/files?per_page=${PAGE_SIZE}&page=${pageNo}`)
      if (!Array.isArray(body)) return ALL
      rows.push(...body)
      if (rows.length >= PR_FILES_CAP) return ALL
      if (body.length < PAGE_SIZE) {
        const names = filenamesOf(rows)
        return names === null ? ALL : toList(names)
      }
    }
    return ALL
  } catch {
    return ALL
  }
}

/** `compare/BASE...HEAD` files. 300 entries or any read error is ALL. */
export function changedFilesCompare(base, head, { gh = defaultGh, repo = process.env.GITHUB_REPOSITORY ?? '' } = {}) {
  if (!gitArg(base) || !gitArg(head) || !/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) return ALL
  try {
    const body = ghJson(gh, `repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`)
    if (!body || typeof body !== 'object' || !Array.isArray(body.files)) return ALL
    if (body.files.length >= COMPARE_FILES_CAP) return ALL
    const names = filenamesOf(body.files)
    return names === null ? ALL : toList(names)
  } catch {
    return ALL
  }
}

/** The CLI's stdout for `argv` (without node + script). Never throws; every failure is `__ALL__\n`. */
export function runCli(argv, deps = {}) {
  let list = ALL
  try {
    const [mode, a, b] = argv
    if (mode === '--git' && argv.length === 3) list = changedFilesGit(a, b, deps)
    else if (mode === '--pr' && argv.length === 2) list = changedFilesPr(a, deps)
    else if (mode === '--compare' && argv.length === 3) list = changedFilesCompare(a, b, deps)
  } catch {
    list = ALL
  }
  if (list === ALL) return `${ALL}\n`
  return list.length === 0 ? '' : `${list.join('\n')}\n`
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.stdout.write(runCli(process.argv.slice(2)))
  process.exit(0)
}
