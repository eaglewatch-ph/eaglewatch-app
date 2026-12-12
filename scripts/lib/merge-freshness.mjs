// Were the PR's green checks run against the main we are about to merge into?
//
// A `pull_request` run does not test the PR branch. It tests GitHub's merge
// commit — "Merge <head> into <base>" — and <base> is whatever main was when
// GitHub last computed that commit. If main moves afterwards, the checks stay
// green and go on describing a combination that no longer exists.
//
// That is how #1228 and #1222 broke main on 2026-09-30 (fixed by #1234). Each
// passed CI alone. #1228's "Typecheck + Vitest" run was created at 02:41:35Z,
// NINE minutes after #1222 had landed (02:32:23Z) — and still tested
//   Merge aea2d60a… into 45ae7847…
// a main from before #1222. GitHub reuses the PR's stored base when it fires
// the event, so the run's creation time says nothing about which main it saw.
// Comparing "when did main last move" against "when did the checks run" would
// have waved #1228 through. The only trustworthy record of the base a run
// tested is the merge commit it checked out, which actions/checkout prints in
// every job log:
//   HEAD is now at f9640c9 Merge aea2d60a1c1d… into 45ae7847911c…
//
// First, though: are these checks even the current head's? `gh pr checks`
// reads the PR's last-commit status rollup, a different field from its head
// ref, and right after a push or `gh pr update-branch` the two can disagree —
// the old head's all-green checks would then be judged as the new head's. So
// every required check is first bound to the head through its own job record
// (`head_sha`); a mismatch is 'unbound', and the gate waits for the head's
// own runs rather than judging someone else's.
//
// Then it asks two questions, cheapest and most certain first:
//   1. Does the PR head already CONTAIN main's tip? Then every merge of that
//      head with any main up to the tip is the head itself — whatever base the
//      checks saw, they tested exactly what will land. No log needed.
//   2. Otherwise, did every required check's job log say it merged into
//      main's tip? If any says an older base, the checks are stale.
// Anything we cannot read is 'unknown', and unknown is treated like stale:
// the cost of a false "stale" is one more CI run; the cost of a false "fresh"
// is the broken main this exists to prevent. See merge-gate.mjs for what it
// does with each verdict (update the branch and re-wait, or refuse).

import { isDocsPath, matchesPath } from './expected-checks.mjs'
import { parseYaml } from '../pipeline/lib/yaml.mjs'
import { validateConfig } from '../pipeline/lib/config.mjs'
import { matchGlob } from '../pipeline/lib/glob.mjs'

const SHA = /^[0-9a-f]{40}$/

// actions/checkout's own line for a pull_request checkout. The subject is the
// message GitHub writes on the test-merge commit, and has read
// "Merge <head> into <base>" since pull_request workflows existed.
const TESTED_MERGE = /HEAD is now at [0-9a-f]+ Merge ([0-9a-f]{40}) into ([0-9a-f]{40})/

/**
 * Pull the head and base a job actually tested out of its log.
 *
 * @param {string} logText  the job log (or its first slice — the checkout step
 *                          prints this within the first few KB)
 * @returns {{ head: string, base: string } | null}  null when the log does not
 *   carry the line (no checkout step, log expired, a push-event run)
 */
export function parseTestedMerge(logText) {
  const m = TESTED_MERGE.exec(logText ?? '')
  return m ? { head: m[1], base: m[2] } : null
}

/**
 * The Actions job id from a check's details link
 * (…/actions/runs/<run>/job/<job>), or null for a non-Actions check.
 */
export function jobIdFromLink(link) {
  return /\/actions\/runs\/\d+\/job\/(\d+)/.exec(link ?? '')?.[1] ?? null
}

/**
 * @typedef {object} TestedCheck
 * @property {string} name
 * @property {string|null} runHead  the job's own `head_sha`; null when unreadable
 * @property {{ head: string, base: string } | null} [tested]  from parseTestedMerge;
 *   null when the job log could not be read or did not carry the line; omitted
 *   when the caller skipped the log read because the head contains the tip
 */

/**
 * @typedef {object} Freshness
 * @property {'fresh'|'stale'|'unknown'|'unbound'} verdict
 * @property {string} why  one line for the operator
 * @property {{ name: string, base: string }[]} [staleChecks]  on 'stale': each check that
 *   tested an OLDER MAIN, with the base it tested (input to assessStaleChecks)
 * @property {boolean} [onlyOlderMain]  on 'stale': true when older-main checks are the ONLY
 *   problem — no check tested another head, none was unreadable. Only then can
 *   assessStaleChecks clear the verdict; anything else needs the update.
 */

/**
 * Decide whether the required checks tested what will land. Pure — the caller
 * does the I/O.
 *
 * @param {object} args
 * @param {string|null}  args.baseTip  current sha of the base branch; null when unreadable
 * @param {string}       args.headSha  the PR's current head sha
 * @param {boolean|null} args.headContainsBase  whether headSha has baseTip as an
 *   ancestor (compare API behind_by === 0); null when that read failed
 * @param {TestedCheck[]} args.tested  one entry per required check that passed
 * @returns {Freshness}
 */
export function freshnessVerdict({ baseTip, headSha, headContainsBase, tested }) {
  if (!baseTip || !SHA.test(baseTip)) {
    return { verdict: 'unknown', why: "could not read the base branch's current tip" }
  }
  const tip = short(baseTip)

  // Before anything else: are these the current head's checks at all?
  const unbound = tested.filter((t) => t.runHead !== headSha)
  if (unbound.length) {
    return {
      verdict: 'unbound',
      why: unbound
        .map((t) =>
          t.runHead
            ? `"${t.name}" is green for head ${short(t.runHead)}, not the PR's ${short(headSha)}`
            : `could not read which head "${t.name}" ran on`,
        )
        .join('; '),
    }
  }

  // Question 1 — exact without any log: main is already inside the head.
  if (headContainsBase === true) {
    return { verdict: 'fresh', why: `the branch already contains main's tip ${tip}` }
  }

  // Nothing required ran, so there is no verdict that could have gone stale.
  // (Whether that is acceptable is verdictFor's call, not this one's.)
  if (tested.length === 0) {
    return { verdict: 'fresh', why: 'no required checks to have gone stale' }
  }

  // Question 2 — what each required check's job actually merged into.
  const stale = []
  const olderMain = []
  let otherProblem = false
  const unreadable = []
  for (const t of tested) {
    if (!t.tested) {
      unreadable.push(t.name) // null, or omitted by a caller that should not have
      otherProblem = true
    } else if (t.tested.head !== headSha) {
      // A re-run keeps its original merge commit, so an old run can be green
      // on a head the PR no longer has.
      stale.push(`"${t.name}" tested head ${short(t.tested.head)}, not the PR's ${short(headSha)}`)
      otherProblem = true
    } else if (t.tested.base !== baseTip) {
      stale.push(`"${t.name}" tested against main ${short(t.tested.base)}; main is now ${tip}`)
      olderMain.push({ name: t.name, base: t.tested.base })
    }
  }
  if (stale.length) {
    return {
      verdict: 'stale',
      why: stale.join('; '),
      staleChecks: olderMain,
      onlyOlderMain: !otherProblem && olderMain.length > 0,
    }
  }
  if (unreadable.length) {
    return {
      verdict: 'unknown',
      why: `could not read which main these checks tested: ${unreadable.join(', ')}`,
    }
  }
  return { verdict: 'fresh', why: `every required check tested against main's tip ${tip}` }
}

/**
 * What the gate does next with a freshness verdict.
 *
 *   'merge'  — fresh
 *   'wait'   — unbound: the checks judged were not the current head's; wait
 *              for that head's own runs (bounded by maxWaits), never update
 *   'update' — stale/unknown and we may still bring the branch up to date
 *              (`gh pr update-branch`, then wait for the new runs)
 *   'block'  — stale/unknown and updating is off (--no-update / --dry-run) or
 *              the round budget is spent because main keeps moving
 *
 * @param {object} args
 * @param {Freshness['verdict']} args.verdict
 * @param {number}  args.updatesDone  how many times this run already updated the branch
 * @param {number}  args.maxUpdates
 * @param {boolean} args.mayUpdate    false under --no-update or --dry-run
 * @param {number}  [args.waitsDone]  how many times this run already re-waited on 'unbound'
 * @param {number}  [args.maxWaits]
 * @returns {'merge'|'wait'|'update'|'block'}
 */
export function nextFreshnessStep({
  verdict,
  updatesDone,
  maxUpdates,
  mayUpdate,
  waitsDone = 0,
  maxWaits = 0,
}) {
  if (verdict === 'fresh') return 'merge'
  // Updating the branch would not help: the runs we lack are for a head that
  // already exists. Waiting is read-only, so --dry-run may do it too.
  if (verdict === 'unbound') return waitsDone < maxWaits ? 'wait' : 'block'
  if (!mayUpdate) return 'block'
  return updatesDone < maxUpdates ? 'update' : 'block'
}

// ── May a check that ran against an OLDER main still stand? ──────────────────
//
// "Stale" means the check tested main as it was at base B; main's tip is T now.
// That only matters if what landed on main between B and T could change the
// check's answer. Two reasons it cannot (owner-approved 2026-10-08, after #1276
// — a migration-only PR — burned six update rounds because main moved faster
// than CI):
//
//   1. NARROW — none of the files main changed in B..T is one the check watches
//      (its `paths` in expected-checks.mjs, via the same matchesPath() the gate
//      uses to decide the check is obliged). A docs/skills-only main commit
//      cannot change a Vitest result. A check registered `when: 'always'` has no
//      `paths`: it watches every file except what isDocsPath() calls docs — the
//      docs-only classifier's own definition of "not an input to any check" (see
//      checkWatches()).
//   2. DATABASE-PR CARVE-OUT — every file the PR changes is a migration or a SQL
//      test, and main changed only app code: nothing under supabase/** or
//      scripts/**, no test file, no package/lockfile/tsconfig/vitest config. The
//      ~14 unit tests that read migration text live under scripts/ or are test
//      files, so a code-only main change cannot change how they see the PR's SQL.
//      The carve-out never covers a file the check NAMES in its `paths` (an
//      explicit registration, not the "everything but docs" of `when: 'always'`):
//      that is a declared input, even when it is app code. SQL arms / Replay list
//      lib/movements/status-transitions.ts because an arm reads it (GM_UPDATABLE_COLUMNS
//      parity), so main changing it leaves those two stale; Typecheck + Vitest keeps
//      the carve-out.
//      Residual risk: code that breaks only TOGETHER with the PR's schema change
//      is caught after the merge by e2e / the nightly, not here.
//
// Anything we cannot read — no compare result, a status other than ahead /
// identical, a file list that may be cut off — leaves the check stale.

// GitHub's compare endpoint lists at most 300 files; a list that long may be cut off.
export const COMPARE_FILES_LIMIT = 300
// The PR's file list is read through GET pulls/<n>/files, paginated, and GitHub stops that
// endpoint at 3000 files: a list that long may be cut off.
export const PR_FILES_CAP = 3000

/**
 * The `gh` arguments that page through every file PR `prNumber` changes, one JSON object per line:
 * `{"f": filename, "p": previous_filename | null, "s": status}`. A rename lists BOTH names (the new one, then
 * `previous_filename`) in the file list: the PR changes the old path too (it removes it), and the disjoint-behind rule below
 * must see a main change to it. The status says which paths the PR ADDS (rule 4b below) - one read, so the list and the
 * statuses cannot come from two different heads.
 */
export function prFilesApiArgs(prNumber) {
  return ['api', '--paginate', `repos/{owner}/{repo}/pulls/${prNumber}/files?per_page=100`, '--jq', '.[] | {f: .filename, p: (.previous_filename // null), s: .status} | tojson']
}

// pulls/<n>/files statuses whose `filename` is a path the PR brings into existence.
const ADDING_STATUSES = new Set(['added', 'renamed', 'copied'])

/**
 * What the output of `gh ...prFilesApiArgs(n)` says: every path the PR changes (`files`, a rename under both names) and the
 * paths it ADDS (`added`: status added, or the new name of a renamed / copied file). Null when any line is not a file record -
 * a line we cannot parse is not a file list. `added` is null when any record carries no status (the plain JSON-string lines an
 * older caller wrote): then which paths are new is unknown.
 * @returns {{ files: string[], added: string[] | null } | null}
 */
export function parsePrFilesDetail(out) {
  const files = []
  const added = []
  let addedKnown = true
  for (const line of String(out ?? '').split('\n')) {
    if (!line.trim()) continue
    let rec
    try {
      rec = JSON.parse(line)
    } catch {
      return null
    }
    if (typeof rec === 'string') {
      files.push(rec)
      addedKnown = false
      continue
    }
    if (!rec || typeof rec !== 'object' || typeof rec.f !== 'string') return null
    if (rec.p !== undefined && rec.p !== null && typeof rec.p !== 'string') return null
    files.push(rec.f)
    if (typeof rec.p === 'string') files.push(rec.p)
    if (typeof rec.s !== 'string') addedKnown = false
    else if (ADDING_STATUSES.has(rec.s)) added.push(rec.f)
  }
  return { files, added: addedKnown ? added : null }
}

/**
 * The paths in the output of `gh ...prFilesApiArgs(n)`, or null when it is not a file list. Shared by the merge gate and the
 * post-merge audit so the two cannot read the same PR differently.
 */
export function parsePrFilesOutput(out) {
  return parsePrFilesDetail(out)?.files ?? null
}

// What a database-only PR may touch (the carve-out's first half).
const DATABASE_PR_PATHS = ['supabase/migrations/**', 'scripts/sql-arms/**', 'supabase/tests/**']

/** Is every file of the PR a migration or a SQL test (and the list complete)? */
export function isDatabaseOnlyPr(prFiles) {
  if (!Array.isArray(prFiles) || prFiles.length === 0 || prFiles.length >= PR_FILES_CAP) return false
  return prFiles.every((f) => DATABASE_PR_PATHS.some((p) => matchesPath(p, f)))
}

const TEST_FILE = /\.(test|spec)\.[^/]+$/
const TEST_DIR = /(^|\/)(__tests__|e2e)\//
// The carve-out is an ALLOWLIST: main's new commits must be app code. Anything not
// named here blocks it — supabase/, scripts/, .github/ (how the checks run), root
// files, config, package files, and data files such as .json / .sql / .yml that a
// validator may read directly (lib/dmc/placeholder-history-inventory.json is read
// by the replay guard).
const APP_DIRS = ['app/', 'components/', 'lib/', 'hooks/', 'public/', 'docs/']
const APP_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|css|md|svg|png|jpg|webp|ico)$/

/** Is this a non-test source / asset file under an app directory? */
export function isAppCodeFile(file) {
  return (
    APP_DIRS.some((d) => file.startsWith(d)) &&
    APP_EXTENSIONS.test(file) &&
    !TEST_FILE.test(file) &&
    !TEST_DIR.test(file)
  )
}

/**
 * Does this file, changed on main, rule out the carve-out? Everything that is not
 * app code (isAppCodeFile) — which covers supabase/** and scripts/** (where
 * migration-text tests and their helpers live), .github/**, any test file, and the
 * package / tsconfig / vitest config that decides how tests run.
 */
export function blocksDatabaseCarveOut(file) {
  return !isAppCodeFile(file)
}

/**
 * Could a change to `file` on main change `check`'s result?
 * - `paths` registration: the file matches one of them.
 * - `when: 'always'` (the checks branch protection requires, so they report on every
 *   PR and carry no `paths`): the file is not docs. isDocsPath() is the docs-only
 *   classifier's line between "cannot change what a check proves" and input — which
 *   is why non-markdown under docs/audits/ (two SQL arms read it) is NOT docs there.
 *   Typecheck + Vitest skips its steps on exactly that line; static-guards.yml's
 *   push-to-main filter leaves docs out on the same reasoning.
 * - a status-reported guard, or a shape we do not know: every file — never skip on a
 *   registration we cannot read. (Statuses are not freshness-bound today anyway.)
 *
 * @param {{ paths?: string[], when?: string, reportedBy?: string }} check
 * @param {string} file
 */
export function checkWatches(check, file) {
  if (Array.isArray(check.paths)) return check.paths.some((p) => matchesPath(p, file))
  if (check.when === 'always' && check.reportedBy !== 'status') return !isDocsPath(file)
  return true
}

/**
 * @typedef {object} StaleVerdict
 * @property {string} name
 * @property {string} base   the main this check tested
 * @property {boolean} valid  true = main's newer commits cannot change this check's result
 * @property {'narrow'|'db-carve-out'|null} rule  which rule cleared it
 * @property {string} why    one line for the operator
 */

/**
 * Judge each stale check. Pure — the caller reads the compare API.
 *
 * @param {object} args
 * @param {{ name: string, base: string }[]} args.staleChecks  checks that tested an older main
 * @param {string[]} args.prFiles  every path the PR changes
 * @param {Record<string, { status?: string, files?: string[] | null } | null | undefined>} args.mainChangedFilesByBase
 *   per base sha: the compare API's `status` and the paths of its `files`
 *   (renames list both names); null / missing when the call failed
 * @param {{ name: string, paths?: string[], when?: string, reportedBy?: string }[]} args.expectedChecks  the registry
 * @returns {StaleVerdict[]}
 */
export function assessStaleChecks({ staleChecks, prFiles, mainChangedFilesByBase, expectedChecks }) {
  const dbOnly = isDatabaseOnlyPr(prFiles)
  return staleChecks.map(({ name, base }) => {
    const stale = (why) => ({ name, base, valid: false, rule: null, why })
    const check = expectedChecks.find((e) => e.name === name)
    if (!check) return stale(`"${name}" is not in the check registry, so what it watches is unknown`)

    const cmp = mainChangedFilesByBase?.[base]
    if (!cmp) return stale(`could not read what main changed since ${short(base)}`)
    if (cmp.status !== 'ahead' && cmp.status !== 'identical') {
      return stale(`main is '${cmp.status}' relative to ${short(base)}, not ahead of it`)
    }
    const files = cmp.files
    if (!Array.isArray(files) || files.length >= COMPARE_FILES_LIMIT) {
      return stale(`main's changes since ${short(base)} may be truncated (compare lists at most ${COMPARE_FILES_LIMIT} files)`)
    }

    const touched = files.filter((f) => checkWatches(check, f))
    const since = `main's ${files.length} new file(s) since ${short(base)}`
    if (touched.length === 0) {
      return { name, base, valid: true, rule: 'narrow', why: `${since} touch nothing it watches` }
    }
    // A file the check lists in its `paths` is a declared input (see rule 2 in the header).
    const declared = Array.isArray(check.paths) ? touched : []
    if (dbOnly && declared.length === 0 && !files.some(blocksDatabaseCarveOut)) {
      return {
        name,
        base,
        valid: true,
        rule: 'db-carve-out',
        why: `${since} are app code only (database-only PR; none is a script, test, workflow, supabase, data or config file)`,
      }
    }
    const shown = touched.slice(0, 3).join(', ') + (touched.length > 3 ? `, +${touched.length - 3} more` : '')
    return stale(`${since} include ${shown}, which it watches`)
  })
}

// ── May a PR that is BEHIND main merge on its stale checks because main's new files are disjoint from it? ──
//
// The claude-pipeline's own merge (`P merge --owner-go`, its lib/finalgate.mjs behindFreshEnough) accepts a PR that lacks
// commits of main when `merge.behind_base: disjoint` is set in the BASE commit's pipeline config and main's new commits
// touch none of the PR's files nor anything that changes how its checks run. It then runs this gate with
// `--no-update --expect-head <sha>` — and the gate, which judges the same fact from the checks' own point of view
// ("Typecheck + Vitest" and "Static guards" are `when: 'always'`: they watch every non-docs file), would call the checks
// stale on ANY app change on main and, unable to update, refuse. The owner's ruling was inert here (Codex R1-B1 on #1694).
// This is the gate's half of the same rule, so the two cannot disagree. It applies only where the gate may NOT update the
// branch (--no-update / --expect-head); where it may, the update-and-recheck path stays (see merge-gate.mjs).
//
// Same semantics as the pipeline's (every doubt is a refusal):
//   1. the BASE commit's policy (main's tip, never the PR's copy) is valid and has merge.behind_base: disjoint;
//   2. GitHub says the PR is mergeable (a readable mergeStateStatus, MERGEABLE);
//   3. the paths main changed since each stale check's base share none with the PR's paths (folded: NFC + lower case;
//      renames count both names, on main's side from the compare API and on the PR's side from pulls/<n>/files);
//   4. none of main's changed paths matches the built-in list below, the base's verify.ci_proof_inputs or its
//      merge.behind_base_stale_paths (nocase);
//   4b. main did not EMPTY a directory the PR ADDS a file into (the merge would recreate a directory main deleted). Only PR
//      files that are added (or the new name of a rename / copy) count: a PR file that already existed and is modified sits in
//      a directory main cannot have emptied without removing that file, which rule 3 already catches as a shared path. This is
//      exact, and the same fact the pipeline judges from the two git trees: git keeps no empty directories, so removing the
//      last file under a directory removes the directory AND every ancestor that held nothing else. For each added path take
//      its DEEPEST ancestor directory that has a file main removed under it (folded: NFC + lower case; segment-wise, so app is
//      not apps) - the candidate. None: nothing under any ancestor was removed, so main cannot have emptied one. Otherwise ask
//      `dirExistsAtTip` (injected: this function does no I/O) whether the candidate is still a directory at main's tip: if it
//      is, every shallower ancestor is too, and nothing under the deeper ones was removed, so the added file is safe; if it
//      is not, main emptied it and the PR would recreate it. The question is asked with the PR's own spelling of the path and
//      the answer is case-exact, so a directory that differs from the PR's only in case reads as missing and refuses (fail
//      closed). Lookups are cached per candidate and capped at DIR_LOOKUP_CAP distinct directories (more: refuse). An
//      unreadable answer (null, anything but true / false, a throw, or no `dirExistsAtTip` while a candidate exists) refuses.
//      Not refused, and never looked up: a PR that only modifies files (any removals), removals under no
//      ancestor of an added file (main removes app/a/x.ts, PR adds lib/y.ts), a root-level added file (no
//      directory to recreate), or a root-level removal (no directory to remove). A PR whose added-file list could not be read
//      is refused.
// The pipeline's own lists are not vendored (only its config / glob / yaml libraries are), so they are copied below; keep
// them in step with CI_PROOF_PROTECTED and BEHIND_TOOLCHAIN there.

// Paths whose change on main changes how the checks run.
export const BEHIND_BUILT_IN_GLOBS = Object.freeze([
  '.github/**',
  '.claude/pipeline.yml',
  'scripts/verify*',
  'scripts/verify*/**',
  '**/.gitattributes',
  '**/.gitmodules',
  '**/.nvmrc',
  '**/.node-version',
  '**/.tool-versions',
])
// The mergeStateStatus values GitHub reports for a PR it will still merge (never BEHIND: strict protection refuses it itself).
// The most distinct directories rule 4b will ask main's tip about (each is one or more API reads in the gate); more refuses.
export const DIR_LOOKUP_CAP = 25
export const READABLE_MERGE_STATES = Object.freeze(['CLEAN', 'HAS_HOOKS', 'UNSTABLE', 'BLOCKED'])

const nfc = (s) => String(s).normalize('NFC')
const fold = (p) => nfc(p).toLowerCase()
const shownList = (list) => list.slice(0, 3).join(', ') + (list.length > 3 ? `, +${list.length - 3} more` : '')

/**
 * merge.behind_base / behind_base_stale_paths / verify.ci_proof_inputs from the text of the BASE commit's pipeline
 * config, parsed exactly as the pipeline parses it (parseYaml, then validateConfig).
 *
 * @param {string | null | undefined} ymlText  null = the file could not be read
 * @returns {{ ok: true, stale: string[], inputs: string[] } | { ok: false, reason: string }}
 */
export function parseBehindPolicy(ymlText) {
  if (typeof ymlText !== 'string') return { ok: false, reason: "main's pipeline config could not be read" }
  let parsed
  try {
    parsed = validateConfig(parseYaml(ymlText))
  } catch (err) {
    return { ok: false, reason: `main's pipeline config could not be parsed (${String(err?.message ?? err).split('\n')[0]})` }
  }
  if (!parsed.ok) return { ok: false, reason: `main's pipeline config is not valid (${parsed.errors.slice(0, 2).join('; ')})` }
  const { merge, verify } = parsed.config
  if (merge?.behind_base !== 'disjoint') {
    return { ok: false, reason: `merge.behind_base is ${JSON.stringify(merge?.behind_base ?? null)} in main's pipeline config, not "disjoint"` }
  }
  return { ok: true, stale: [...(merge.behind_base_stale_paths ?? [])], inputs: [...(verify?.ci_proof_inputs ?? [])] }
}

/**
 * Judge the disjoint-behind rule. Pure — the caller reads main's policy, the compare API and GitHub's mergeability.
 *
 * @param {object} args
 * @param {ReturnType<typeof parseBehindPolicy> | null | undefined} args.policy  main's tip, never the PR's copy
 * @param {string | null | undefined} args.mergeable          GitHub's `mergeable` for the PR
 * @param {string | null | undefined} args.mergeStateStatus   GitHub's `mergeStateStatus`
 * @param {string[]} args.prFiles   every path the PR changes (renames: both names)
 * @param {string[] | null | undefined} args.prAdded  the paths the PR adds (status added, or the new name of a rename / copy);
 *   null / absent = could not be read, which refuses (rule 4b)
 * @param {(dir: string) => boolean | null} [args.dirExistsAtTip]  is `dir` (the PR's spelling, no trailing slash) a directory at
 *   main's tip? true / false; null, any other value or a throw = could not be read, which refuses. Only called when a removal
 *   sits under an ancestor of an added file (rule 4b), at most DIR_LOOKUP_CAP distinct directories, once each
 * @param {string[]} args.bases     the main shas the stale checks tested
 * @param {Record<string, { status?: string, files?: string[] | null, removed?: string[] | null } | null | undefined>} args.mainChangedFilesByBase
 *   per base: readMainChanged's result (compare status; paths of its files, renames both names; the paths removed or renamed away)
 * @returns {{ ok: true, why: string, mainFiles: number } | { ok: false, why: string }}
 */
export function assessDisjointBehind({ policy, mergeable, mergeStateStatus, prFiles, prAdded, dirExistsAtTip, bases, mainChangedFilesByBase }) {
  const no = (why) => ({ ok: false, why })
  try {
    if (!policy || policy.ok !== true) return no(policy?.reason ?? "main's merge.behind_base policy is unknown")
    if (!READABLE_MERGE_STATES.includes(mergeStateStatus)) {
      return no(`GitHub's mergeStateStatus is ${JSON.stringify(mergeStateStatus ?? null)}, not one of ${READABLE_MERGE_STATES.join('|')}`)
    }
    if (mergeable !== 'MERGEABLE') return no(`GitHub's mergeable is ${JSON.stringify(mergeable ?? null)}, not MERGEABLE`)
    if (!Array.isArray(prFiles) || prFiles.length === 0 || prFiles.length >= PR_FILES_CAP) {
      return no("the PR's changed-file list is empty or may be cut off")
    }
    if (!Array.isArray(bases) || bases.length === 0) return no('no stale check base to compare main against')

    const mainFiles = new Set()
    const removed = new Set()
    for (const base of bases) {
      const cmp = mainChangedFilesByBase?.[base]
      if (!cmp) return no(`could not read what main changed since ${short(base)}`)
      if (cmp.status !== 'ahead' && cmp.status !== 'identical') return no(`main is '${cmp.status}' relative to ${short(base)}, not ahead of it`)
      if (!Array.isArray(cmp.files) || cmp.files.length >= COMPARE_FILES_LIMIT) {
        return no(`main's changes since ${short(base)} may be truncated (compare lists at most ${COMPARE_FILES_LIMIT} files)`)
      }
      if (!Array.isArray(cmp.removed)) return no(`could not tell which files main removed since ${short(base)}`)
      for (const f of cmp.files) mainFiles.add(f)
      for (const f of cmp.removed) removed.add(f)
    }

    const prFolded = new Set(prFiles.map(fold))
    const shared = [...mainFiles].filter((p) => prFolded.has(fold(p)))
    if (shared.length > 0) return no(`main changed ${shared.length} file(s) this PR also touches (${shownList(shared)})`)

    const globs = [...BEHIND_BUILT_IN_GLOBS, ...policy.inputs, ...policy.stale]
    for (const p of mainFiles) {
      const hit = globs.find((g) => matchGlob(p, g, { nocase: true }) || matchGlob(nfc(p), nfc(g), { nocase: true }))
      if (hit !== undefined) return no(`main changed ${p}, which changes how the checks run (matches ${hit})`)
    }

    // 4b, exact (see the header): for each added file, the deepest ancestor directory with a removal under it is the only one
    // main can have emptied; ask whether it still exists at main's tip.
    if (!Array.isArray(prAdded)) return no("could not tell which of the PR's files are new (rule against adding into a directory main deleted)")
    const removedList = [...removed].map((r) => ({ r, folded: fold(r) }))
    const looked = new Map() // candidate (the PR's spelling) -> true | false | null
    for (const added of prAdded) {
      const segs = String(added).split('/').slice(0, -1) // [] for a root-level path: no directory to recreate
      let cand // deepest first
      let under
      for (let k = segs.length; k >= 1 && cand === undefined; k--) {
        const dir = segs.slice(0, k).join('/')
        const prefix = fold(dir) + '/'
        const hit = removedList.find((x) => x.folded.startsWith(prefix))
        if (hit) {
          cand = dir
          under = hit.r
        }
      }
      if (cand === undefined) continue
      if (!looked.has(cand)) {
        if (looked.size >= DIR_LOOKUP_CAP) {
          return no(`too many directories to check against main's tip (more than ${DIR_LOOKUP_CAP}; e.g. ${cand}/)`)
        }
        let exists = null
        try {
          if (typeof dirExistsAtTip === 'function') exists = dirExistsAtTip(cand)
        } catch {
          exists = null
        }
        looked.set(cand, exists === true || exists === false ? exists : null)
      }
      const exists = looked.get(cand)
      if (exists === null) return no(`could not read whether ${cand}/ still exists at main's tip (this PR adds ${added} into it; main removed ${under})`)
      if (exists === false) {
        return no(`main removed ${under}, emptying ${cand}/ that this PR adds ${added} into (the merge would recreate a directory main deleted)`)
      }
    }
    return { ok: true, why: `main's ${mainFiles.size} new file(s) touch none of this PR's files or how its checks run`, mainFiles: mainFiles.size }
  } catch (err) {
    return no(`could not compare main's new commits with the PR: ${String(err?.message ?? err).split('\n')[0]}`)
  }
}

function short(sha) {
  return String(sha).slice(0, 8)
}
