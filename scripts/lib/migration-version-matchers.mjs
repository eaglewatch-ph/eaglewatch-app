// Matchers and pure analysis for the migration-version guard
// (`scripts/check-migration-versions.mjs` / `npm run lint:migrations`).
//
// They live in their own module for the reason every guard in this family
// gets split out: **the failure mode is silent.** The supabase CLI keys
// `schema_migrations` on the leading digits before the first `_`, so two
// files that resolve to the same version don't error until someone runs
// `supabase db reset` and hits `schema_migrations_pkey` 23505 — which is
// exactly how 31 duplicate stamps piled up over ~6 weeks with nobody
// noticing (prod applies migrations one at a time via MCP, so nothing else
// ever reads these filenames as a set). A parser that under-matches here
// doesn't throw; it just quietly stops reporting a real collision, and the
// guard prints the same cheerful `✓ N migrations, all versions unique and
// well-formed` either way.
//
// So the unit test in `scripts/__tests__/` is dominated by NEGATIVE
// assertions — filenames that must NOT be grandfathered, must NOT dedupe,
// must NOT be accepted as 14 digits — because a happy-path test would not
// have caught any of that.
//
// The `readdirSync`, the `.sort()`, and the reporting/`process.exit` stay in
// the guard script; this module is pure string-in, data-out.

/**
 * Leading version prefix: digits up to (not including) the first `_`.
 *
 * `[0-9]+` is greedy, but `_` is not a digit, so it can only ever consume up
 * to the underscore — it does NOT run past it into the rest of the filename.
 * For the split-form bug shape `20260101_120000_name.sql` this captures
 * `20260101` (8 digits), not `20260101120000`: the parser sees the first `_`
 * as the end of the version, which is exactly why two split-form files from
 * the same day collide — they share that 8-digit prefix even though their
 * *times* differ. That collision is the actual failure mode split-form
 * filenames caused in production; see the duplicate-version check below.
 */
const VERSION_PREFIX = /^([0-9]+)_/

/**
 * Grandfathered pre-timestamp prefixes (000_bootstrap … 045_enable_realtime).
 *
 * Hand-rolled numeric ranges are a classic off-by-one trap, so every boundary
 * is pinned in the test: 000_ and 045_ must match; 046_, 050_, 099_ and the
 * 4-digit look-alike 0451_ must not. `04[0-5]` is deliberately its own
 * alternative rather than folding into `0[0-4][0-9]` — that broader form
 * would grandfather 046_..049_, which were never issued as legacy numbers.
 */
const LEGACY_NUMBERED = /^(0[0-3][0-9]|04[0-5])_/

/** Parse a migration filename's leading version, or `null` if it has none. */
function parseVersion(file) {
  const m = VERSION_PREFIX.exec(file)
  return m ? m[1] : null
}

/**
 * Run the guard's rule over a list of `.sql` filenames and return the same
 * problem strings the CLI prints — no filesystem access, so a test can drive
 * the whole rule with a synthetic array instead of the real migrations
 * directory.
 *
 * Files are judged in the order given. The guard passes them already sorted
 * (matching the CLI's applied order), so "first occurrence wins, later ones
 * are the duplicate" matches which file is actually the second one applied.
 * This function does not sort — sorting here would silently decouple the
 * reported "first" file from the file the CLI actually applies first.
 */
function analyzeFilenames(files) {
  const problems = []
  const seen = new Map()

  for (const file of files) {
    const version = parseVersion(file)
    if (version === null) {
      problems.push(`${file}: no leading version prefix (expected YYYYMMDDHHMMSS_name.sql)`)
      continue
    }

    if (seen.has(version)) {
      problems.push(
        `duplicate version ${version}: "${seen.get(version)}" and "${file}" — ` +
          `the second breaks \`supabase db reset\` with schema_migrations_pkey 23505. ` +
          `Bump one stamp by a second.`,
      )
    } else {
      seen.set(version, file)
    }

    // A legacy-numbered file is exempt from the LENGTH check (its version is
    // 3 digits by design) but deliberately NOT from the duplicate check above
    // — two files both misusing the same "045_" prefix are still a genuine
    // collision, not a grandfathered pattern.
    if (version.length !== 14 && !LEGACY_NUMBERED.test(file)) {
      problems.push(
        `${file}: version "${version}" is ${version.length} digits, expected 14 ` +
          `(YYYYMMDDHHMMSS). Split-form YYYYMMDD_HHMMSS_ names collapse to one ` +
          `version per day and collide.`,
      )
    }
  }

  return problems
}

/** Numeric order of two version strings (a legacy 3-digit prefix sorts below any 14-digit stamp). */
const compareVersions = (a, b) => {
  const x = BigInt(a)
  const y = BigInt(b)
  return x < y ? -1 : x > y ? 1 : 0
}

/**
 * Compare this branch's migrations with origin/main's (pure; the script gathers the filename lists from git).
 *
 * `added` are the working-tree files that are NOT on main under the same filename (a file present on both sides is not added, so it can
 * never be its own duplicate). Each added file with a parseable version is judged against main:
 *   - duplicate: main has a DIFFERENT file with the same version (FAIL: once merged, replay hits schema_migrations_pkey 23505);
 *   - older: a lower version than main's newest file (WARNING: it applies out of order on a replay, usually a stale branch).
 * `branches` maps another remote branch to its migration filenames (warning only): a file there that is not on main and has an added file's
 * version under a different filename will collide with ours whichever of the two merges second.
 */
function compareWithMain({ added, main, branches = {} }) {
  const mainSet = new Set(main)
  const mainByVersion = new Map()
  let newest = null // { version, file }
  for (const file of main) {
    const version = parseVersion(file)
    if (version === null) continue
    if (!mainByVersion.has(version)) mainByVersion.set(version, file)
    const c = newest === null ? 1 : compareVersions(version, newest.version)
    if (c > 0 || (c === 0 && file > newest.file)) newest = { version, file }
  }

  const ours = []
  for (const file of added) {
    const version = parseVersion(file)
    if (version !== null && !mainSet.has(file)) ours.push({ file, version })
  }

  const duplicates = []
  const older = []
  for (const { file, version } of ours) {
    const mainFile = mainByVersion.get(version)
    if (mainFile !== undefined) duplicates.push({ version, file, mainFile, newestFile: newest.file })
    else if (newest !== null && compareVersions(version, newest.version) < 0) older.push({ version, file, newestFile: newest.file })
  }

  const otherBranch = []
  for (const [branch, files] of Object.entries(branches)) {
    for (const file of files) {
      if (mainSet.has(file)) continue
      const version = parseVersion(file)
      if (version === null) continue
      const mine = ours.find((o) => o.version === version && o.file !== file)
      if (mine) otherBranch.push({ branch, version, file, ours: mine.file })
    }
  }

  return { duplicates, older, otherBranch }
}

/** Turn compareWithMain's result into the lines the guard prints: `errors` fail the run, `warnings` do not. */
function formatMainComparison({ duplicates, older, otherBranch }) {
  const errors = duplicates.map(
    (d) =>
      `duplicate version ${d.version}: "${d.file}" (this branch) and "${d.mainFile}" (origin/main) — ` +
      `once merged the second breaks \`supabase db reset\` with schema_migrations_pkey 23505. ` +
      `Renumber "${d.file}" above main's newest migration "${d.newestFile}".`,
  )
  const warnings = [
    ...older.map(
      (o) =>
        `WARNING: "${o.file}" is older than origin/main's newest migration "${o.newestFile}"; it would apply out of order on a replay. ` +
        `Renumber it above main's newest unless the order is deliberate.`,
    ),
    ...otherBranch.map(
      (b) =>
        `WARNING: "${b.file}" on ${b.branch} has the same version ${b.version} as this branch's "${b.ours}"; ` +
        `whichever merges second must renumber.`,
    ),
  ]
  return { errors, warnings }
}

const MIGRATIONS_PREFIX = 'supabase/migrations/'

/** The migration filenames (no directory) among a PR's changed file paths. */
function migrationNamesOf(paths) {
  return (paths ?? [])
    .map((p) => (typeof p === 'string' ? p : p?.path))
    .filter((p) => typeof p === 'string' && p.startsWith(MIGRATIONS_PREFIX) && p.endsWith('.sql') && !p.slice(MIGRATIONS_PREFIX.length).includes('/'))
    .map((p) => p.slice(MIGRATIONS_PREFIX.length))
}

/**
 * The first 14-digit stamp at or after `version` (stepping one minute at a time) that is not in `taken`; null for a version that is not a
 * 14-digit YYYYMMDDHHMMSS stamp. Minutes keep the result a real timestamp, so it reads like the hand-picked stamps around it.
 */
function nextFreeStamp(version, taken) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(version)
  if (!m) return null
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])
  const pad = (n) => String(n).padStart(2, '0')
  for (let i = 1; i <= 100_000; i++) {
    const d = new Date(t + i * 60_000)
    const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
    if (!taken.has(stamp)) return stamp
  }
  return null
}

/**
 * Compare the migrations this branch ADDS with the migration files of the other OPEN pull requests (pure; the script gathers the PR list
 * from `gh pr list --json number,headRefName,files`).
 *
 * `added` are this branch's migration filenames that are not on main; `main` is main's filename list; `openPrs` is
 * `[{ number, headRefName, files: [path | { path }] }]`; `own` is `{ number?, headRefName? }`, the PR being checked, which is never its own
 * clash (matched by number or by branch name). A file another PR touches that is already on main is an edit, not a new stamp, so it is
 * ignored. Each clash carries `suggested`, the next stamp that is free on main, in any open PR and among this branch's own files.
 */
function compareWithOpenPrs({ added, main, openPrs, own = {} }) {
  const mainSet = new Set(main)
  const others = (openPrs ?? []).filter(
    (pr) => !(own.number != null && pr.number === own.number) && !(own.headRefName && pr.headRefName === own.headRefName),
  )
  const theirs = []
  for (const pr of others) {
    for (const file of migrationNamesOf(pr.files)) {
      const version = parseVersion(file)
      if (version !== null && !mainSet.has(file)) theirs.push({ pr: pr.number, file, version })
    }
  }
  const taken = new Set()
  for (const file of [...main, ...added]) {
    const v = parseVersion(file)
    if (v !== null) taken.add(v)
  }
  for (const t of theirs) taken.add(t.version)

  const clashes = []
  for (const file of added) {
    const version = parseVersion(file)
    if (version === null || mainSet.has(file)) continue
    let suggested // one suggestion per file of this branch, computed on its first clash and reused for every clash of that file
    for (const t of theirs) {
      if (t.version !== version || t.file === file) continue // the same file in two PRs lands once: no duplicate version
      if (suggested === undefined) {
        suggested = nextFreeStamp(version, taken)
        if (suggested) taken.add(suggested) // the next file's clash must not be handed the same stamp
      }
      clashes.push({ version, file, pr: t.pr, prFile: t.file, suggested })
    }
  }
  return { clashes }
}

/** Turn compareWithOpenPrs's result into failing lines naming the clashing PR/file and the next free stamp. */
function formatOpenPrComparison({ clashes }) {
  return clashes.map((c) => {
    const rest = c.file.slice(c.version.length)
    const fix = c.suggested ? `Rename it to "${c.suggested}${rest}" (the next free stamp); this branch's later migrations must still sort after it.` : 'Renumber it to a free stamp.'
    return (
      `duplicate version ${c.version}: "${c.file}" (this branch) and "${c.prFile}" (open PR #${c.pr}) — ` +
      `whichever merges second breaks \`supabase db reset\` with schema_migrations_pkey 23505. ${fix}`
    )
  })
}

export { VERSION_PREFIX, LEGACY_NUMBERED, parseVersion, analyzeFilenames, compareVersions, compareWithMain, formatMainComparison, migrationNamesOf, nextFreeStamp, compareWithOpenPrs, formatOpenPrComparison }
