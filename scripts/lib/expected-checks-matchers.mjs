// Matchers and pure analysis functions for the expected-checks registry guard
// (`scripts/check-expected-checks.mjs` / `npm run lint:checks`).
//
// WHY this module exists: this guard is the meta-guard. Every other static
// guard (`lint:tz`, `lint:authz`, `lint:wide-scope`, the tap-target guard, …)
// is only enforced because this file's twin, scripts/lib/expected-checks.mjs,
// says a PR touching its paths is OBLIGED to report it — and `npm run merge`
// reads that obligation, not the workflow file itself. If check-expected-checks
// ever silently stops noticing that a workflow triggers on pull_request, or
// silently accepts a registration that can never be satisfied, every guard
// behind it becomes advisory without anyone deciding that on purpose. That is
// the exact failure this guard was built to catch (a workflow going red used
// to mean nothing, because nothing enumerated "the checks that must exist" —
// see the header of check-expected-checks.mjs) — so this module cannot afford
// to repeat the mistake it exists to prevent.
//
// ── STRUCTURE vs CLAIMS: the rule that decides every scope question here ────
//
// This module reads workflow text at TWO different scopes on purpose, and the
// two are not interchangeable. Collapsing either into the other reopens a hole,
// so both directions are pinned in the tests (search `RAW SCOPE` and
// `STRUCTURE SCOPE` in scripts/__tests__/expected-checks-matchers.test.ts).
//
//   * `triggersOnPullRequest` reads RAW text and is deliberately EAGER.
//     Its polarity is: a trigger it cannot see means the workflow is never
//     obliged to register, so it can go red without blocking a merge — silent,
//     and in the direction that removes enforcement. Over-flagging fails LOUD
//     (a human reads an unexpected "not registered" finding and dismisses it),
//     so a `pull_request:` inside a comment or a `run: |` block still counts.
//     That is a KNOWN, ACCEPTED false positive, not an oversight.
//
//   * Job resolution (`parseWorkflowJobs`, and the orphan/advisory analyses
//     built on it) reads STRUCTURE — YAML comments and block-scalar bodies
//     stripped, and only a real job's own `name:` considered. Its polarity is
//     the opposite: a DECOY that satisfies the lookup means a renamed job reads
//     as healthy while its registration has become unsatisfiable, so every PR
//     touching its paths would be blocked forever as "never reported". Text
//     inside a heredoc, a comment, a step, a `with:` block or an `env:` map is
//     not a job, and must not resolve one.
//
// ── Why a parser, and what happens when it cannot parse ────────────────────
//
// Job resolution used to be a pair of regexes over raw text (`^\s+name: X` and
// `^\s{2}<key>:$`). Ten fail-open shapes were measured against the real guard
// before this rewrite — a `run: |` heredoc line, a split-dash step's `name:`,
// an `actions/upload-artifact` `with: name:`, a job-level `env: name:`, a
// top-level block scalar carrying a 2-space job key, and (on the trigger side)
// a quoted `"pull_request":` key, a 4-space-indented one, a block-sequence
// `on:` list, and a plain-scalar `on: pull_request`. Each read identically to
// the thing being absent, so the guard's verdict could not change in either
// direction — which is what makes the class expensive: "green" stops being
// evidence that anything was measured.
//
// A regex cannot separate a job's `name:` from an artifact's, because that
// distinction is indentation, and indentation is structure. So this module
// carries a small indentation-aware YAML walker — enough to find `jobs:`, its
// job keys, and each job's OWN direct `name:` child, and nothing more. It is
// still not a YAML library, so it FAILS CLOSED: any construct inside `jobs:`
// the walker does not recognise (a flow-style job map, a block-scalar job
// name, a second `jobs:` key, a workflow with no `jobs:` at all) is REPORTED,
// never silently skipped. That is the same backstop `check-cron-registry.mjs`
// grew for the same reason — an unparsed entry that produces no finding is
// indistinguishable from a clean one.

// ── Scope 1: RAW — the pull_request trigger predicate ───────────────────────

/**
 * The event name itself. `(?![\w-])` is what keeps `pull_request_review:`,
 * `pull_request_review_comment:` and friends out — they are not PR-check
 * triggers, and `_` is a word character, so the lookahead fails on them.
 */
const PR_EVENT = String.raw`pull_request(?:_target)?(?![\w-])`

/**
 * Does this workflow body declare a PR trigger?
 *
 * Four alternatives, because GitHub Actions accepts the same trigger written
 * at least that many ways and every spelling it cannot see is a silent loss of
 * enforcement (see the module docblock for why this predicate is the one place
 * that errs toward over-flagging):
 *
 *   1. BLOCK-MAPPING key — `  pull_request:`, at ANY indent, bare or quoted.
 *      Indent-agnostic on purpose: this repo writes 2-space YAML today, but a
 *      4-space `on:` block is valid YAML that used to read as no trigger at
 *      all. Quoted keys (`"pull_request":`) are the shape a repo reaches for
 *      after being bitten by YAML 1.1 parsing a bare `on` as the boolean true,
 *      so quoting one key and quoting its siblings is a natural next step.
 *   2. BLOCK SEQUENCE — `on:\n  - push\n  - pull_request`.
 *   3. FLOW form on the `on:` line — `on: [pull_request]`, `on: { pull_request: … }`.
 *   4. PLAIN SCALAR on the `on:` line — `on: pull_request` (a single event).
 *
 * `[ \t]` rather than `\s` throughout: `\s` matches a newline, so `^\s+` can
 * start on one line and finish on the next, which would let a column-0 key
 * preceded by a blank line match for the wrong reason.
 *
 * What it deliberately still does NOT match: `pull_request_review:`,
 * `pull_request_review_comment:`, and the other `pull_request_*` events, which
 * are not PR-check triggers. See the regression tests.
 */
export const PULL_REQUEST_TRIGGER = new RegExp(
  [
    String.raw`^[ \t]+["']?${PR_EVENT}["']?[ \t]*:`,
    String.raw`^[ \t]+-[ \t]*["']?${PR_EVENT}["']?[ \t]*$`,
    String.raw`^["']?on["']?[ \t]*:[ \t]*(?:[[{][^\n]*\b${PR_EVENT}|["']?${PR_EVENT}["']?[ \t]*$)`,
  ].join('|'),
  'm',
)

export function triggersOnPullRequest(body) {
  return PULL_REQUEST_TRIGGER.test(body)
}

// ── Scope 2: STRUCTURE — a small indentation-aware YAML walker ──────────────

/** A block-scalar value: `|`, `>`, with any chomping/indent indicator. */
const BLOCK_SCALAR_VALUE = /^[|>](?:[+-]?\d*|\d*[+-]?)$/

/**
 * The column at which a line's content starts — leading spaces only.
 *
 * A sequence item's dash is deliberately NOT skipped. For `      - run: |` that
 * makes the recorded block-scalar column 6 rather than the key's 8, so the
 * scalar stays open for two extra columns. That direction is the safe one: it
 * blanks MORE, and over-blanking erases structure (fail LOUD) where
 * under-blanking leaves a decoy standing (fail OPEN). It can never reach a job
 * key, which sits at indent 2 — far left of any step's dash.
 */
function keyColumn(line) {
  let i = 0
  while (line[i] === ' ') i++
  return i
}

/**
 * Split `key: value` starting at column `from`, honouring quoted keys and
 * YAML's rule that a bare key ends at the first `:` followed by a space or the
 * end of the line (so `image: node:20` has the key `image`, not `image: node`).
 * Returns `null` when the line is not a mapping entry at all.
 */
function splitKeyValue(line, from) {
  let i = from
  let key
  const q = line[i]
  if (q === '"' || q === "'") {
    i++
    let buf = ''
    while (i < line.length) {
      if (q === '"' && line[i] === '\\') {
        buf += line[i + 1] ?? ''
        i += 2
        continue
      }
      if (line[i] === q) {
        if (q === "'" && line[i + 1] === "'") {
          buf += "'"
          i += 2
          continue
        }
        i++
        break
      }
      buf += line[i]
      i++
    }
    // An unterminated quote needs no guard of its own: the scan runs off the
    // end of the line, so the `line[i] !== ':'` test below returns null.
    key = buf
    while (line[i] === ' ') i++
  } else {
    let j = from
    while (j < line.length && !(line[j] === ':' && (j + 1 === line.length || line[j + 1] === ' '))) j++
    if (j >= line.length) return null
    key = line.slice(from, j).trimEnd()
    i = j
  }
  if (line[i] !== ':') return null
  return { key, value: line.slice(i + 1).trim() }
}

/**
 * Drop a trailing `# comment`, quote-aware so a `#` inside a scalar survives.
 *
 * KNOWN LIMITATION, and it fails CLOSED: an apostrophe used as punctuation
 * (`name: Don't run  # note`) opens a single-quoted scalar that never closes,
 * so the trailing comment is kept and the parsed name carries it. The name
 * then fails to match its registration and the guard reports an orphan — loud,
 * and a human fixes the workflow or the registry. The opposite (stripping too
 * much) could erase a real `name:`, which is why this is the direction chosen.
 */
function stripTrailingComment(line) {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (inDouble) {
      if (c === '\\') i++
      else if (c === '"') inDouble = false
      continue
    }
    if (inSingle) {
      if (c === "'") {
        if (line[i + 1] === "'") i++
        else inSingle = false
      }
      continue
    }
    if (c === '"') inDouble = true
    else if (c === "'") inSingle = true
    else if (c === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
      return line.slice(0, i).trimEnd()
    }
  }
  return line
}

/**
 * Blank out everything that is TEXT rather than STRUCTURE — comments, and the
 * body of every block scalar (`run: |`, `notes: >`, …) — line for line, so
 * reported line numbers stay true to the original file.
 *
 * This is the single mechanism that stops a `run: |` heredoc printing
 * `name: Static guards` from resolving a registration. Exported so the tests
 * can pin it directly rather than only through its callers.
 *
 * CRLF is normalised first: a `\r` left at the end of a line is not a space,
 * so every `[ \t]*$`-anchored test in this module would silently stop matching
 * on a CRLF file — the trap that cost `check-claude-md.mjs` a whole extra pass.
 */
export function stripYamlNoise(body) {
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  const out = []
  let scalarKeyCol = null
  for (const raw of lines) {
    const firstNonSpace = raw.search(/[^ \t]/)
    if (scalarKeyCol !== null) {
      // A blank line stays inside the scalar; anything indented past the key
      // is its body; anything at or left of the key closes it.
      if (firstNonSpace === -1) {
        out.push('')
        continue
      }
      if (firstNonSpace > scalarKeyCol) {
        out.push('')
        continue
      }
      scalarKeyCol = null
    }
    if (firstNonSpace === -1) {
      out.push('')
      continue
    }
    // A whole-line comment needs no special case: stripTrailingComment
    // returns '' when the first non-space character is the '#'.
    const line = stripTrailingComment(raw)
    out.push(line)
    const col = keyColumn(line)
    const kv = splitKeyValue(line, col)
    if (kv && BLOCK_SCALAR_VALUE.test(kv.value)) scalarKeyCol = col
  }
  return out.join('\n')
}

function unquoteScalar(value) {
  if (value.length >= 2 && value[0] === '"' && value.endsWith('"')) {
    try {
      return JSON.parse(value)
    } catch {
      return value.slice(1, -1)
    }
  }
  if (value.length >= 2 && value[0] === "'" && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  return value
}

/**
 * Walk a workflow's `jobs:` block and return every job's key and its OWN
 * `name:`, plus a list of constructs this walker could not read.
 *
 * `{ jobs: [{ key, name, line }], unparsed: string[], hasJobsBlock: boolean }`
 *
 * `name` is `null` for a job that declares none — which is meaningful, not
 * missing data: `gh pr checks` reports a job's `name:` when it has one and its
 * `jobs:` key when it does not, so `name ?? key` is exactly the string a check
 * reports under. See `reportedCheckNames`.
 *
 * The walk is deliberately shallow. A job's `name:` must be a DIRECT child of
 * the job — same indent as its `runs-on:` — so a `name:` belonging to a step,
 * a `with:` block, an `env:` map, or a `strategy.matrix` is at a different
 * indent and is never considered. That single rule is what closes four of the
 * measured decoy shapes; block-scalar and comment bodies are already gone by
 * the time this runs, which closes the rest.
 *
 * Everything it cannot classify goes to `unparsed` and is REPORTED by the
 * guard (Direction 4), never skipped: an entry that produces no finding
 * because nothing read it is indistinguishable from a clean one.
 */
export function parseWorkflowJobs(body) {
  const lines = stripYamlNoise(body).split('\n')
  const jobs = []
  const unparsed = []

  const jobsLines = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line === '' || line[0] === ' ' || line[0] === '\t') continue
    const kv = splitKeyValue(line, keyColumn(line))
    if (kv && kv.key === 'jobs') jobsLines.push(i)
  }

  if (jobsLines.length === 0) return { jobs, unparsed, hasJobsBlock: false }
  if (jobsLines.length > 1) {
    unparsed.push(
      `\`jobs:\` appears ${jobsLines.length} times at column 0 (lines ` +
        `${jobsLines.map((n) => n + 1).join(', ')}); only the first is parsed`,
    )
  }

  const start = jobsLines[0]
  const head = splitKeyValue(lines[start], keyColumn(lines[start]))
  if (head.value !== '') {
    unparsed.push(
      `line ${start + 1}: \`jobs:\` carries an inline value (\`${head.value.slice(0, 40)}\`) — ` +
        `a flow-style jobs map is not parsed, so no job name can be resolved from this workflow`,
    )
    return { jobs, unparsed, hasJobsBlock: true }
  }

  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i] !== '' && lines[i][0] !== ' ' && lines[i][0] !== '\t') {
      end = i
      break
    }
  }

  let jobIndent = null
  for (let i = start + 1; i < end; i++) {
    if (lines[i] === '') continue
    jobIndent = lines[i].search(/[^ \t]/)
    break
  }
  if (jobIndent === null) {
    unparsed.push(`line ${start + 1}: \`jobs:\` block is empty`)
    return { jobs, unparsed, hasJobsBlock: true }
  }

  for (let i = start + 1; i < end; i++) {
    const line = lines[i]
    if (line === '') continue
    const indent = line.search(/[^ \t]/)
    if (indent > jobIndent) continue // inside the job body opened below
    if (indent < jobIndent) {
      unparsed.push(
        `line ${i + 1}: \`${line.trim().slice(0, 50)}\` sits inside \`jobs:\` but is indented ` +
          `less than the job keys (${indent} < ${jobIndent})`,
      )
      continue
    }

    const kv = splitKeyValue(line, indent)
    if (!kv) {
      unparsed.push(
        `line ${i + 1}: \`${line.trim().slice(0, 50)}\` is at job-key indent but is not a \`key:\` mapping`,
      )
      continue
    }
    if (kv.value !== '') {
      unparsed.push(
        `line ${i + 1}: job \`${kv.key}\` carries an inline value (\`${kv.value.slice(0, 40)}\`) — ` +
          `a flow-style job body is not parsed, so its \`name:\` cannot be resolved`,
      )
      jobs.push({ key: kv.key, name: null, line: i + 1 })
      continue
    }

    let bodyEnd = end
    for (let j = i + 1; j < end; j++) {
      if (lines[j] === '') continue
      if (lines[j].search(/[^ \t]/) <= jobIndent) {
        bodyEnd = j
        break
      }
    }
    let childIndent = null
    for (let j = i + 1; j < bodyEnd; j++) {
      if (lines[j] === '') continue
      childIndent = lines[j].search(/[^ \t]/)
      break
    }

    let name = null
    let nameProblem = null
    for (let j = i + 1; childIndent !== null && j < bodyEnd; j++) {
      const l = lines[j]
      if (l === '' || l.search(/[^ \t]/) !== childIndent) continue
      const child = splitKeyValue(l, childIndent)
      if (!child || child.key !== 'name') continue
      if (child.value === '') {
        nameProblem =
          `line ${j + 1}: job \`${kv.key}\` has a \`name:\` with no inline value — ` +
          `a multi-line name is not parsed, so the job's reported check name is unknown`
      } else if (BLOCK_SCALAR_VALUE.test(child.value)) {
        nameProblem =
          `line ${j + 1}: job \`${kv.key}\` has a block-scalar \`name: ${child.value}\` — ` +
          `not parsed, so the job's reported check name is unknown`
      } else {
        name = unquoteScalar(child.value)
      }
      break
    }
    if (nameProblem) unparsed.push(nameProblem)
    jobs.push({ key: kv.key, name, line: i + 1 })
  }

  return { jobs, unparsed, hasJobsBlock: true }
}

/**
 * The set of names `gh pr checks` would report for this workflow: each job's
 * `name:`, or its `jobs:` key when it declares none.
 *
 * A job WITH a name is reachable only by that name — its key is not a check
 * name, so it deliberately does not go in the set.
 */
export function reportedCheckNames(body) {
  const { jobs } = parseWorkflowJobs(body)
  return new Set(jobs.map((job) => job.name ?? job.key))
}

// ── The analysis directions (7 is at the bottom of the file) ────────────────

/**
 * Direction 1 of the guard: every workflow that triggers on `pull_request`
 * must be either registered or explicitly excused.
 *
 * `workflowBodiesByFile` is a `Map<relPath, body>` — e.g.
 * `.github/workflows/static-guards.yml` → file contents — built by the guard
 * script from `readdirSync`+`readFileSync` so this function never touches the
 * filesystem itself. Iteration order is whatever order the Map was built in
 * (the guard script sorts it, matching the original behaviour).
 *
 * `registeredWorkflowPaths` is a `Set` of the `workflow` field of every
 * `EXPECTED_CHECKS` entry (already full relative paths, so no join needed
 * here). `knownNonGates` is the `KNOWN_NON_GATES` Map, keyed by bare
 * filename — hence the `.split('/').pop()` below.
 *
 * RAW SCOPE, on purpose — see the module docblock.
 */
export function unregisteredWorkflows(workflowBodiesByFile, registeredWorkflowPaths, knownNonGates) {
  const problems = []
  for (const [rel, body] of workflowBodiesByFile) {
    if (!triggersOnPullRequest(body)) continue
    if (registeredWorkflowPaths.has(rel)) continue
    const file = rel.split('/').pop()
    if (knownNonGates.has(file)) continue

    problems.push(
      `${rel}: triggers on pull_request but is not registered in scripts/lib/expected-checks.mjs ` +
        `— so it is ADVISORY: it can fail without blocking a merge. Either add an ` +
        `EXPECTED_CHECKS entry (name = the job's \`name:\`, paths = the workflow's ` +
        `\`on.pull_request.paths\`), or add it to KNOWN_NON_GATES in this file with a reason.`,
    )
  }
  return problems
}

/**
 * Direction 2 of the guard: every `EXPECTED_CHECKS` registration must still
 * resolve to a real job in an existing workflow.
 *
 * `workflowBodiesByFile` is the same Map as above, keyed by full relative
 * path — so a registration whose `workflow` is not a key in the Map is a
 * registration pointing at a file that does not exist (the guard script only
 * puts files it found under `.github/workflows/` into the Map, so a missing
 * entry here is exactly what `existsSync` returning false meant before).
 *
 * STRUCTURE SCOPE — the name must belong to a real job, not to a step, a
 * `with:` block, an `env:` map, a comment or a `run: |` heredoc.
 */
export function orphanedRegistrations(checks, workflowBodiesByFile) {
  const problems = []
  for (const check of checks) {
    const body = workflowBodiesByFile.get(check.workflow)
    if (body === undefined) {
      problems.push(
        `expected-checks.mjs registers "${check.name}" against ${check.workflow}, which does not exist. ` +
          `Delete the entry or fix the path — a registration pointing at a missing workflow can never ` +
          `be satisfied, so every PR touching its paths would be blocked as "never reported".`,
      )
      continue
    }

    if (check.reportedBy === 'status') {
      // A COMMIT STATUS context is not a job: nothing in the workflow's job list
      // can be named "Test integrity", and demanding one would make the
      // registration unsatisfiable by construction (pipeline-guards.yml's only
      // job is `pipeline-guards`). What CAN rot is the context string — someone
      // renames it in the workflow's `gh api … -f context=…` lines and the
      // registration then waits for a status nobody posts. So require the quoted
      // context to appear in the workflow text.
      //
      // RAW SCOPE, on purpose and unlike the job-name check above: the contexts
      // live inside `run: |` blocks, which the structure walker blanks. The cost
      // is that a comment mentioning the string satisfies this; the price of
      // that decoy is a registration that is wrong without anyone being told,
      // which the merge gate itself surfaces the first time the status never
      // arrives ("never reported" — a block, not a pass).
      if (!body.includes(`"${check.name}"`)) {
        problems.push(
          `expected-checks.mjs registers the commit status "${check.name}" (reportedBy: 'status'), but ` +
            `${check.workflow} never mentions the quoted context "${check.name}". If it was renamed there, ` +
            `rename the registration to match — as written, every PR would be blocked waiting for a ` +
            `status nobody posts.`,
        )
      }
      continue
    }

    if (!reportedCheckNames(body).has(check.name)) {
      problems.push(
        `expected-checks.mjs registers the check name "${check.name}", but ${check.workflow} has no ` +
          `job with \`name: ${check.name}\` (nor a nameless job with that \`jobs:\` key). ` +
          `\`gh pr checks\` reports the JOB name, so this registration can never be satisfied — ` +
          `every PR touching its paths would be blocked. Rename the job back, or update the entry to match.`,
      )
    }
  }
  return problems
}

/**
 * Direction 2b: no workflow may define a JOB whose reported name equals a
 * `reportedBy: 'status'` registration. The merge gate resolves such a name from
 * verified commit statuses only and ignores a same-name check run (a green one must not
 * satisfy or shadow the real verdict), so a job with that name is either dead weight
 * that reads as a gate or an attempt to impersonate one — and a red one blocks every
 * merge. Scans EVERY workflow, registered or not, by the structure walker's job names.
 */
export function statusNameCollisions(checks, workflowBodiesByFile) {
  const statusNames = new Set(checks.filter((c) => c.reportedBy === 'status').map((c) => c.name))
  const problems = []
  for (const [rel, body] of workflowBodiesByFile) {
    for (const name of reportedCheckNames(body)) {
      if (statusNames.has(name)) {
        problems.push(
          `${rel}: defines a job named "${name}", which expected-checks.mjs registers as a commit STATUS ` +
            `(reportedBy: 'status'). A check run of that name can never satisfy the gate (only a verified status ` +
            `from pipeline-guards.yml can), so the job gates nothing and may impersonate a guard. Rename the job.`,
        )
      }
    }
  }
  return problems
}

/**
 * Direction 3 of the guard: every `ADVISORY_CHECKS` entry must be a real,
 * non-gating job — the one place a red check is allowed to not block a
 * merge, so the one place a mistake buys silence.
 *
 * `workflowDir` is passed through only to reproduce the exact message text
 * (`ADVISORY_CHECKS names "${name}", but no workflow in ${workflowDir} …`) —
 * it does no filesystem work, `workflowBodiesByFile` already holds every
 * workflow's contents.
 *
 * STRUCTURE SCOPE, for both of its arms. A decoy silences the "names nothing"
 * arm (fail-open); a decoy in an unrelated file also invents a phantom owner
 * for the KNOWN_NON_GATES arm (fail-loud). Reading structure fixes both.
 */
export function advisoryProblems(advisoryChecks, expectedNames, workflowBodiesByFile, knownNonGates, workflowDir) {
  const problems = []
  for (const [name, reason] of advisoryChecks) {
    if (!reason || !reason.trim()) {
      problems.push(
        `ADVISORY_CHECKS entry "${name}" has no reason. Letting a check fail without ` +
          `blocking is a deliberate call — say why, so the next person can judge it.`,
      )
    }

    if (expectedNames.has(name)) {
      problems.push(
        `"${name}" is in BOTH EXPECTED_CHECKS and ADVISORY_CHECKS. A check cannot be a ` +
          `merge gate and be allowed to fail — the advisory entry would silence the gate. ` +
          `Remove one.`,
      )
      continue
    }

    const owners = []
    for (const [rel, body] of workflowBodiesByFile) {
      if (reportedCheckNames(body).has(name)) owners.push(rel.split('/').pop())
    }

    if (owners.length === 0) {
      problems.push(
        `ADVISORY_CHECKS names "${name}", but no workflow in ${workflowDir} defines a job ` +
          `with that \`name:\` or that \`jobs:\` key. The entry now silences nothing — and if ` +
          `the job was renamed, its replacement is blocking merges again. Fix or delete it.`,
      )
      continue
    }

    for (const owner of owners) {
      if (!knownNonGates.has(owner)) {
        problems.push(
          `ADVISORY_CHECKS marks "${name}" (from ${workflowDir}/${owner}) as non-blocking, but ` +
            `${owner} is not in KNOWN_NON_GATES in this file — so it reads as a real gate. ` +
            `Either add it to KNOWN_NON_GATES with a reason, or drop the advisory entry.`,
        )
      }
    }
  }
  return problems
}

/**
 * Direction 4 — the FAIL-CLOSED backstop.
 *
 * Directions 2 and 3 both answer "does a job with this name exist?", and both
 * treat "the parser found no such job" as a finding. That is only sound while
 * the parser can actually read the file: a workflow it cannot walk yields no
 * jobs, which would resolve nothing and — worse — could make an orphan look
 * like an orphan for the wrong reason, or make a real advisory owner vanish.
 *
 * So every construct the walker did not recognise is reported here by name,
 * and a workflow with no `jobs:` block at all is reported too (every workflow
 * in this repo has one; a file without one is either not a workflow or is
 * shaped in a way this module has never seen). Same reasoning as the
 * unrecognised-entry backstop in `check-cron-registry.mjs`.
 */
export function unparsedJobBlocks(workflowBodiesByFile) {
  const problems = []
  for (const [rel, body] of workflowBodiesByFile) {
    const { unparsed, hasJobsBlock } = parseWorkflowJobs(body)
    if (!hasJobsBlock) {
      problems.push(
        `${rel}: no top-level \`jobs:\` block found. This guard resolves every registered and ` +
          `advisory check name by walking \`jobs:\`, so a workflow it cannot walk silently ` +
          `resolves nothing. Fix the workflow, or teach parseWorkflowJobs its shape.`,
      )
      continue
    }
    for (const problem of unparsed) {
      problems.push(
        `${rel}: ${problem}. Reported rather than skipped: an unparsed job cannot satisfy a ` +
          `registration, and a guard that silently resolves nothing looks exactly like a clean one.`,
      )
    }
  }
  return problems
}

// Workflows that trigger on pull_request but are deliberately NOT merge
// gates. Every entry needs a reason — the point is that skipping registration
// is a decision someone made on purpose, not an oversight. Data, not logic —
// exported so a test can hold it to the same "every entry has a reason"
// discipline `ADVISORY_CHECKS` (scripts/lib/expected-checks.mjs) is held to.
export const KNOWN_NON_GATES = new Map([
  [
    'claude-code-review.yml',
    'AI review bot — advisory commentary by nature; a merge must never depend on it. ' +
      'Opt-in per PR via the `run-review` label since 2026-09-15 (on.pull_request.types: ' +
      '[labeled]); it reviewed every non-draft PR once before that.',
  ],
  [
    'merge-audit.yml',
    'The post-merge auditor itself. It CONSUMES expected-checks.mjs to detect merges ' +
      'that bypassed the gates; registering it as a gate would be circular.',
  ],
  [
    'merge-audit-selftest.yml',
    'Proves merge-audit.yml can still READ a merged PR (the audit was silently blind ' +
      'for weeks until 2026-10). Paths-filtered onto the audit and the libraries it reads ' +
      'through, so it does not run on most PRs — an obligation to report would block ' +
      'every merge. A red on the PR that changes the audit is the signal.',
  ],
  [
    'e2e.yml',
    'Opt-in per PR via the `run-e2e` label (on.pull_request.types: [labeled, synchronize, ' +
      'ready_for_review, converted_to_draft]; no draft event starts it, and converting to draft ' +
      'cancels a running one), plus a ' +
      'nightly run against main (schedule; it was per-push-to-main until 2026-09-07, ' +
      'which cost a quarter of all CI minutes). Since it does not run on most PRs, an ' +
      'obligation to report would block every merge. migration-replay.yml is the ' +
      'always-on subset that IS registered.',
  ],
  [
    'tap-target-smoke.yml',
    'The on-demand half of the WebKit tap-target measure: the `run-tap-smoke` label ' +
      '(on.pull_request.types: [labeled], job-gated to that label so other labels boot ' +
      'no runner), the nightly against main, and workflow_dispatch. It stands up a full ' +
      'ephemeral Supabase stack plus a browser, so it is NOT paths-filtered onto ' +
      'components/** or the portal trees (61% of recent PRs) — the same bargain as ' +
      'e2e.yml. Not a gate: a red says plenty (a control on a phone-first route is under ' +
      '44px in WebKit), but it does not run on MOST PRs, so an obligation to report would ' +
      'block every merge. The always-on subset that IS a gate is the `tap-target guard` ' +
      'step inside static-guards.yml. The measurement itself lives in ' +
      'tap-target-measure.yml (workflow_call), shared with tap-target-smoke-auto.yml.',
  ],
  [
    'tap-target-smoke-auto.yml',
    'The automatic half of the WebKit tap-target measure: a paths-filtered PR trigger ' +
      'for a diff touching a tap-target DEFINITION or the measurement harness ' +
      '(lib/ui/tap-target.ts, e2e/tap-targets/**, e2e/fixtures/**, playwright.config.ts, ' +
      'the tap-target workflows — 6% of recent PRs, and the changes whose blast radius is ' +
      'every swept surface at once). Split out of tap-target-smoke.yml on 2026-09-15: a ' +
      'workflow gets ONE pull_request block, so the label trigger and the paths filter ' +
      'could not share one, and the ~5s "decide" job that used to read the file list ' +
      'instead booted a runner — billed as a full minute — on every ready-for-review, ' +
      '73 times in the week of 2026-09-08, to answer "no" 60 times. Skips drafts. Not a ' +
      'gate for the same reason as its sibling: it runs on few PRs, so an obligation to ' +
      'report would block every merge.',
  ],
  [
    'queue-gate-acceptance.yml',
    'The acceptance harness for queue-gate.yml: `workflow_dispatch` plus a `pull_request: [labeled]` route gated on the ' +
      'label `queue-acceptance`. Its job `Acceptance` calls queue-gate.yml as a reusable workflow, so its checks read ' +
      '`Acceptance / Queue gate`, never the required name; its job `Acceptance / probe queue tips` runs the live pull_request verdict read once. Not a gate: it runs on a labelled PR only, so an obligation to ' +
      'report would block every merge. Direction 12 of lint:checks holds queue-gate.yml to having no workflow_dispatch and ' +
      'no other workflow to a job named exactly `Queue gate`.',
  ],
  [
    'queue-intake.yml',
    'The one cheap no-op job every merge-queue group runs (`Queue intake`) so that queue-guards.yml has a workflow_run to ' +
      'follow. It triggers on merge_group only; Direction 11 of lint:checks names it as the one unaggregated merge_group job.',
  ],
  [
    'queue-guards.yml',
    'The trusted poster: workflow_run on `Queue intake`, always the default branch\'s copy. It PUBLISHES the guard statuses ' +
      '`Test integrity` / `Hard-stop scan` (/ `Cross-model review`) on queue commits, so it is a producer like ' +
      'pipeline-guards.yml, not a verdict of its own; Direction 9 requires it to exist and Direction 10 limits who may write statuses.',
  ],
])

/**
 * Direction 5 of the guard: inside a GATING workflow, every job must be
 * accounted for — registered as a gate, excused as advisory, or named in
 * NON_GATING_JOBS with a reason.
 *
 * THE HOLE THIS CLOSES. Direction 1 keys on the WORKFLOW: a file is "covered"
 * the moment any one of its jobs is registered. So deleting the registration
 * of a SECOND job from an already-registered workflow is invisible — the file
 * is still registered, Direction 1 is still satisfied, and that job has
 * quietly stopped being required for a merge with nothing anywhere saying so.
 * Direction 2 does not catch it either: it walks the registrations that EXIST
 * and asks whether each still resolves, so a registration that is simply GONE
 * is nothing for it to walk. Measured on migration-replay.yml, whose `SQL arms`
 * job (added by #1180 for exactly this reason) can be un-obliged by deleting
 * six lines from expected-checks.mjs with every guard staying green.
 *
 * Workflows in `knownNonGates` are skipped WHOLE: the file already carries a
 * written reason for not gating, and demanding a per-job entry underneath it
 * would be noise restating the same decision N times.
 *
 * STRUCTURE SCOPE — it walks real jobs, for the same reason Direction 2 does:
 * a decoy `name:` in a `with:` block or a `run: |` heredoc must not be able to
 * invent a job that then demands an exemption, nor to satisfy one.
 */
export function unregisteredJobs(
  workflowBodiesByFile,
  checks,
  advisoryChecks,
  knownNonGates,
  nonGatingJobs,
) {
  const problems = []

  // (workflow path → set of registered names) so a registration only counts
  // for the workflow it names. A name registered against a DIFFERENT file must
  // not excuse a same-named job here; Direction 2 owns whether it resolves.
  const registeredByWorkflow = new Map()
  for (const check of checks) {
    if (!registeredByWorkflow.has(check.workflow)) registeredByWorkflow.set(check.workflow, new Set())
    registeredByWorkflow.get(check.workflow).add(check.name)
  }

  for (const [rel, body] of workflowBodiesByFile) {
    if (!triggersOnPullRequest(body)) continue
    const file = rel.split('/').pop()
    if (knownNonGates.has(file)) continue

    const registered = registeredByWorkflow.get(rel) ?? new Set()
    const { jobs } = parseWorkflowJobs(body)

    for (const job of jobs) {
      const name = job.name ?? job.key
      if (registered.has(name)) continue
      if (advisoryChecks.has(name)) continue
      if (nonGatingJobs.has(`${file}:${name}`)) continue

      problems.push(
        `${rel}: job "${name}" is not registered in scripts/lib/expected-checks.mjs, not ` +
          `advisory, and not in NON_GATING_JOBS — so it can go red without blocking a merge, ` +
          `while the workflow around it still looks covered because a SIBLING job is ` +
          `registered. Either add an EXPECTED_CHECKS entry (name = this job's \`name:\`, ` +
          `paths = the workflow's \`on.pull_request.paths\`), or add ` +
          `'${file}:${name}' to NON_GATING_JOBS in this file with a reason.`,
      )
    }
  }

  return problems
}

/**
 * Direction 6 of the guard: every NON_GATING_JOBS entry must be a real,
 * load-bearing exemption.
 *
 * This list is the one place Direction 5 can be silenced, so it gets the same
 * treatment Direction 3 gives ADVISORY_CHECKS. Six ways it rots, and all six
 * share one shape — the entry looks like it is suppressing something and is
 * not, which is indistinguishable from the hole Direction 5 exists to close:
 *
 *   • a malformed key (no `:` separator) — it can never match a job
 *   • an empty reason — the whole point is a decision made in writing
 *   • a workflow that does not exist
 *   • a job that workflow does not define (renamed, deleted, or a typo)
 *   • a job that is ALSO registered as a gate — a direct contradiction, and
 *     Direction 5 reads `registered` first, so the entry is already dead
 *   • a workflow that is wholly excused by KNOWN_NON_GATES, or that does not
 *     trigger on pull_request at all — Direction 5 never reaches either, so
 *     the entry suppresses nothing while implying the job was considered
 */
export function nonGatingJobProblems(
  nonGatingJobs,
  workflowBodiesByFile,
  checks,
  knownNonGates,
  workflowDir,
) {
  const problems = []

  const registeredByWorkflow = new Map()
  for (const check of checks) {
    if (!registeredByWorkflow.has(check.workflow)) registeredByWorkflow.set(check.workflow, new Set())
    registeredByWorkflow.get(check.workflow).add(check.name)
  }

  for (const [key, reason] of nonGatingJobs) {
    const sep = key.indexOf(':')
    if (sep === -1) {
      problems.push(
        `NON_GATING_JOBS key "${key}" is malformed — it must read ` +
          `\`<workflow filename>:<job name>\` (e.g. 'checks.yml:tripwire'). As written it can ` +
          `never match a job, so it excuses nothing.`,
      )
      continue
    }

    const file = key.slice(0, sep)
    const jobName = key.slice(sep + 1)

    if (typeof reason !== 'string' || reason.trim() === '') {
      problems.push(
        `NON_GATING_JOBS entry "${key}" has no reason. Skipping a merge gate is a decision ` +
          `someone makes on purpose — write down why this job must never be obliged to report.`,
      )
    }

    if (jobName === '') {
      problems.push(
        `NON_GATING_JOBS key "${key}" names no job after the colon, so it excuses nothing.`,
      )
      continue
    }

    const rel = `${workflowDir}/${file}`
    const body = workflowBodiesByFile.get(rel)
    if (body === undefined) {
      problems.push(
        `NON_GATING_JOBS entry "${key}" names ${rel}, which does not exist. Delete the entry ` +
          `or fix the filename — as written it suppresses nothing while reading as though ` +
          `that job had been considered and excused.`,
      )
      continue
    }

    if (!reportedCheckNames(body).has(jobName)) {
      problems.push(
        `NON_GATING_JOBS entry "${key}" names a job ${rel} does not define (no \`name: ` +
          `${jobName}\`, and no nameless job with that \`jobs:\` key). The job was renamed or ` +
          `deleted and the exemption rotted — if it was renamed, the NEW name is now ` +
          `unexcused and Direction 5 is about to demand it; update this key rather than ` +
          `adding a second one.`,
      )
      continue
    }

    if ((registeredByWorkflow.get(rel) ?? new Set()).has(jobName)) {
      problems.push(
        `NON_GATING_JOBS entry "${key}" excuses a job that EXPECTED_CHECKS also registers as ` +
          `a gate. The two say opposite things about the same job; Direction 5 honours the ` +
          `registration, so this entry is already dead. Delete whichever one is wrong.`,
      )
      continue
    }

    if (knownNonGates.has(file)) {
      problems.push(
        `NON_GATING_JOBS entry "${key}" sits in ${file}, which KNOWN_NON_GATES already excuses ` +
          `whole. Direction 5 skips that file entirely, so this entry suppresses nothing — ` +
          `delete it, and keep the file-level reason as the single place that decision lives.`,
      )
      continue
    }

    if (!triggersOnPullRequest(body)) {
      problems.push(
        `NON_GATING_JOBS entry "${key}" sits in ${file}, which does not trigger on ` +
          `pull_request. Direction 5 only walks PR-triggering workflows, so this entry ` +
          `suppresses nothing — delete it.`,
      )
    }
  }

  return problems
}

// ── Direction 7: the duplicated `paths:` lists still match the workflows ────
//
// expected-checks.mjs DUPLICATES each workflow's `on.pull_request.paths` (no
// YAML parser is a dependency of this repo). A list that drifts silently
// under-obliges a PR (the workflow runs, nothing says the merge needed it) or
// over-obliges it (a check that never runs blocks the merge as "never
// reported"). The reader below therefore accepts ONE strict shape and REFUSES
// every other, and the caller turns a refusal into a finding — so a wrong parse
// can never fail OPEN, the one place a parser here must not.
//
// Accepted shape (comments and blank lines allowed anywhere):
//
//   on:                        <- column 0
//     push:                    <- exactly 2 spaces (also pull_request:)
//       paths:                 <- exactly 4 spaces
//         - 'glob'             <- exactly 6 spaces; single, double or bare
//
// A sibling key of `paths:` (`types:`, `branches:`) at 4 spaces is skipped
// together with its deeper children, and its items may sit at the key's own
// indent (`types:` / `    - opened`) because only `paths` content matters.
//
// Three catch-alls run over the WHOLE `on:` block (from `on:` to the next
// column-0 key) so valid YAML in a style this reader does not know can never
// read as "no paths": the first child line must be at indent 2; any line that
// looks like a (bare or quoted) `paths` / `paths-ignore` key the state machine
// did not consume is refused; a `<<` merge key anywhere is refused; and a
// column-0 line that is not a mapping key (`}`, `]`, `-`) is refused.
// Everything else under a push /
// pull_request trigger is a refusal: flow sequences, anchors / aliases,
// `paths-ignore:`, block scalars, tabs, a mis-indented item, an empty
// `paths:`, a quoted trigger key, and an inline / sequence `on:` in a file that
// mentions `paths:` anywhere.

const PATHS_KEY_ANYWHERE = /(?:^|[\s{,])paths(?:-ignore)?[ \t]*:/m
/** A `paths` / `paths-ignore` key in any spelling: bare or quoted, line-leading or inside a flow map. */
const PATHS_KEY_LOOKALIKE = /(?:^|[\s{,])["']?paths(?:-ignore)?["']?[ \t]*:/
/** A YAML merge key (`<<:`), bare or quoted. */
const MERGE_KEY_LOOKALIKE = /(?:^|[\s{,])["']?<<["']?[ \t]*:/

/** Net open flow brackets in a value, ignoring quoted text. > 0 means it continues on the next line. */
function flowDepth(value) {
  let depth = 0
  let quote = null
  for (let i = 0; i < value.length; i++) {
    const c = value[i]
    if (quote) {
      if (c === '\\' && quote === '"') i++
      else if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'") quote = c
    else if (c === '{' || c === '[') depth++
    else if (c === '}' || c === ']') depth--
  }
  return depth
}

/** A column-0 line that legitimately ends the `on:` block: a mapping key (not `-`, `}`, `]`, …) or a document marker. */
function endsOnBlock(line) {
  if (/^(?:---|\.\.\.)[ \t]*$/.test(line)) return true
  return !/^[-[\]{},&*!|>%@`?]/.test(line) && splitKeyValue(line, 0) !== null
}

/** `{ ok: false, reason }` helper. */
const refuse = (reason) => ({ ok: false, reason })

/**
 * Read the `paths:` lists under a workflow's `on: push` / `on: pull_request`.
 *
 * `{ ok: true, triggers: { push?: string[], pull_request?: string[] } }` or
 * `{ ok: false, reason }`. A trigger with no `paths:` is simply absent from
 * `triggers` — "runs on every push/PR", which is meaningful, not missing data.
 */
export function parseTriggerPaths(body) {
  const lines = stripYamlNoise(body).split('\n')
  const hasPathsAnywhere = lines.some((l) => PATHS_KEY_ANYWHERE.test(l))

  const onIdx = []
  lines.forEach((l, i) => {
    if (/^on[ \t]*:/.test(l)) onIdx.push(i)
  })
  if (onIdx.length > 1) return refuse('more than one top-level `on:` key')
  if (onIdx.length === 0) {
    // Quoted / odd spelling of the key (`"on":`, `true:`) — unreadable. Only a
    // problem when there is a `paths:` we might be failing to see.
    return hasPathsAnywhere
      ? refuse('no top-level `on:` key at column 0, but the file contains `paths:`')
      : { ok: true, triggers: {} }
  }

  const start = onIdx[0]
  const inline = splitKeyValue(lines[start], 0)?.value ?? ''
  if (inline !== '') {
    // `on: pull_request`, `on: [push, pull_request]`, `on: { … }`.
    return hasPathsAnywhere
      ? refuse(`inline \`on: ${inline}\` form in a file that contains \`paths:\``)
      : { ok: true, triggers: {} }
  }

  // Pre-scan the whole `on:` block span: where it ends, and the catch-alls that
  // do not depend on the state machine below.
  let end = lines.length
  let firstChild = true
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === '') continue
    if (/\t/.test(line)) return refuse(`tab character on line ${i + 1}`)
    const indent = keyColumn(line)
    if (indent === 0) {
      if (endsOnBlock(line)) {
        end = i
        break
      }
      return refuse(`line ${i + 1}: column-0 line \`${line.trim()}\` inside the \`on:\` block (not a mapping key)`)
    }
    if (firstChild) {
      firstChild = false
      if (indent !== 2) {
        return refuse(`line ${i + 1}: first line under \`on:\` is at ${indent}-space indent (the reader requires exactly 2)`)
      }
    }
    if (MERGE_KEY_LOOKALIKE.test(line)) return refuse(`line ${i + 1}: YAML merge key inside the \`on:\` block`)
  }

  const triggers = {}
  const seen = new Set()
  const consumed = new Set() // line indexes of paths keys / items the state machine understood
  let current = null // 'push' | 'pull_request' | null (a trigger we do not read)
  let ownsBlock = false // current === null, but the indent-2 key was a block-form trigger we skip
  let st = null // per-trigger state: { sawPaths, inPaths, items }

  const closePaths = () => {
    if (current && st?.sawPaths && st.items.length === 0) {
      return refuse(`empty \`paths:\` under \`${current}:\``)
    }
    if (current && st?.sawPaths) triggers[current] = st.items
    return null
  }

  for (let i = start + 1; i < end; i++) {
    const line = lines[i]
    if (line.trim() === '') continue
    const indent = keyColumn(line)

    if (indent === 1) return refuse(`line ${i + 1}: 1-space indent inside \`on:\``)

    if (indent === 2) {
      const closed = closePaths()
      if (closed) return closed
      current = null
      ownsBlock = false
      st = null
      const kv = /^ {2}-(?:[ ]|$)/.test(line) ? null : splitKeyValue(line, 2)
      if (!kv) {
        // `on:` as a block sequence (`- push`).
        if (hasPathsAnywhere) return refuse(`line ${i + 1}: \`on:\` block is not a mapping but the file contains \`paths:\``)
        continue
      }
      const quoted = line[2] === '"' || line[2] === "'"
      if (quoted && (kv.key === 'push' || kv.key === 'pull_request')) {
        return refuse(`line ${i + 1}: quoted trigger key \`${kv.key}\``)
      }
      if (kv.key !== 'push' && kv.key !== 'pull_request') {
        ownsBlock = kv.value === ''
        continue
      }
      if (seen.has(kv.key)) return refuse(`duplicate \`${kv.key}:\` trigger`)
      seen.add(kv.key)
      if (/^[&*]/.test(kv.value)) return refuse(`line ${i + 1}: anchor or alias on \`${kv.key}:\``)
      if (kv.value !== '') {
        // `pull_request: { branches: [main] }` is fine; one hiding `paths` is not.
        if (/paths/.test(kv.value)) return refuse(`line ${i + 1}: inline \`${kv.key}:\` value mentions paths`)
        if (flowDepth(kv.value) > 0) {
          return refuse(`line ${i + 1}: multi-line flow value on \`${kv.key}:\` — write the trigger as a block mapping`)
        }
        continue
      }
      current = kv.key
      st = { sawPaths: false, inPaths: false, items: [] }
      continue
    }

    if (current === null) {
      // Under a trigger we do not read. A `paths:` it owns at the key indent is
      // understood (and irrelevant); anything else paths-shaped is caught below.
      if (ownsBlock && indent === 4) {
        const own = splitKeyValue(line, 4)
        if (own && (own.key === 'paths' || own.key === 'paths-ignore') && line[4] !== '"' && line[4] !== "'") consumed.add(i)
      }
      continue
    }

    if (indent === 3) return refuse(`line ${i + 1}: 3-space indent under \`${current}:\``)

    if (indent === 4) {
      if (/^ {4}-(?:[ ]|$)/.test(line)) {
        // A sequence item at the key's own indent. Fine under a sibling key
        // (`types:`, `branches:`) — only `paths` content matters — but the
        // paths list itself must be indented by 2.
        if (st.inPaths) return refuse(`line ${i + 1}: sequence item at key indent; indent items by 2`)
        continue
      }
      const kv = splitKeyValue(line, 4)
      if (!kv) return refuse(`line ${i + 1}: not a \`key: value\` line, at the key indent under \`${current}:\``)
      if (/^[&*]/.test(kv.value)) return refuse(`line ${i + 1}: anchor or alias under \`${current}:\``)
      if (kv.key === '<<') return refuse(`line ${i + 1}: YAML merge key under \`${current}:\``)
      if (kv.key === 'paths' || kv.key === 'paths-ignore') consumed.add(i)
      if (kv.key === 'paths-ignore') {
        return refuse(`\`paths-ignore:\` under \`${current}:\` — express it as an allow-list \`paths:\``)
      }
      if (kv.key === 'paths') {
        if (line[4] === '"' || line[4] === "'") return refuse(`line ${i + 1}: quoted \`paths\` key`)
        if (st.sawPaths) return refuse(`duplicate \`paths:\` under \`${current}:\``)
        if (kv.value !== '') {
          const shape = BLOCK_SCALAR_VALUE.test(kv.value)
            ? 'block scalar'
            : /^[[{]/.test(kv.value)
              ? 'flow sequence'
              : 'inline value'
          return refuse(`\`paths:\` under \`${current}:\` is a ${shape} (\`${kv.value}\`) — write one \`- item\` per line`)
        }
        st.sawPaths = true
        st.inPaths = true
        continue
      }
      // Some other sibling key (`types:`, `branches:`): ends any open paths list.
      if (st.inPaths && st.items.length === 0) return refuse(`empty \`paths:\` under \`${current}:\``)
      st.inPaths = false
      continue
    }

    // indent >= 5
    if (!st.inPaths) continue // child of a sibling key we skip
    if (indent !== 6) return refuse(`line ${i + 1}: \`paths:\` item at ${indent}-space indent (expected exactly 6)`)
    const m = /^ {6}-[ ]+(.*)$/.exec(line)
    if (!m) return refuse(`line ${i + 1}: expected \`- <glob>\` under \`paths:\``)
    const raw = m[1].trim()
    if (raw === '') return refuse(`line ${i + 1}: empty \`paths:\` item`)
    if (/^[|>]/.test(raw)) return refuse(`line ${i + 1}: block scalar \`paths:\` item`)
    if (/^[&*[{]/.test(raw)) return refuse(`line ${i + 1}: anchor, alias or flow value in \`paths:\` item`)
    if (raw[0] === '"' || raw[0] === "'") {
      if (raw.length < 2 || raw[raw.length - 1] !== raw[0]) {
        return refuse(`line ${i + 1}: unterminated or trailing text after quoted \`paths:\` item`)
      }
    } else if (/:(?:\s|$)/.test(raw)) {
      return refuse(`line ${i + 1}: \`paths:\` item looks like a mapping (\`${raw}\`)`)
    }
    const item = unquoteScalar(raw)
    if (item === '') return refuse(`line ${i + 1}: empty \`paths:\` item`)
    st.items.push(item)
    consumed.add(i)
  }

  // Catch-all: a paths-shaped key the state machine never consumed is valid YAML
  // in a shape this reader does not know (wrong nesting, odd indent, flow map) —
  // refuse it rather than read the workflow as "no paths".
  for (let i = start + 1; i < end; i++) {
    if (!consumed.has(i) && PATHS_KEY_LOOKALIKE.test(lines[i])) {
      const key = /paths-ignore/.test(lines[i]) ? 'paths-ignore' : 'paths'
      return refuse(`line ${i + 1}: a \`${key}\` key the reader did not consume (unexpected nesting or indent)`)
    }
  }

  const closed = closePaths()
  if (closed) return closed
  return { ok: true, triggers }
}

/** Expand a workflow's `*.ts` to the repo's root-level .ts files. */
function expandWorkflowGlobs(list, rootTsFiles) {
  const out = new Set()
  for (const entry of list) {
    if (entry === '*.ts') for (const f of rootTsFiles) out.add(f)
    else out.add(entry)
  }
  return out
}

const sortedDiff = (a, b) => [...a].filter((x) => !b.has(x)).sort()
const quoteList = (xs) => xs.map((x) => `\`${x}\``).join(', ')

/**
 * The shape of ONE registration's obligation (see the header of
 * scripts/lib/expected-checks.mjs): exactly one of a non-empty `paths` list,
 * `when: 'always'` (or 'review-check', only on the Cross-model review status); `reportedBy`, when present, is 'status'; `skipsDocsOnly`, when
 * present, is `true` and rides only on `when: 'always'`. Returns the findings
 * (empty = well formed).
 *
 * Pure, and called from pathDriftProblems so the script wiring stays one line.
 * It exists because `expectedFor` fails CLOSED on a value it does not know
 * (oblige) — which keeps a typo safe but is invisible, so the typo must also be
 * a finding, or the registry would read as healthy while obliging by accident.
 */
export function registrationShapeProblems(check) {
  const out = []
  const who = `"${check.name}" (${check.workflow})`
  if (check.skipsDocsOnly !== undefined && (check.skipsDocsOnly !== true || check.when !== 'always')) {
    out.push(
      `expected-checks.mjs: ${who} has skipsDocsOnly: ${JSON.stringify(check.skipsDocsOnly)} — the only recognised ` +
        `value is \`true\`, and only together with \`when: 'always'\` (it marks a job whose steps skip themselves on a ` +
        `docs-only PR; Direction 8 then holds the workflow to the shared classifier).`,
    )
  }
  if (check.reportedBy !== undefined && check.reportedBy !== 'status' && !(check.reportedBy === 'check' && check.when === 'always')) {
    out.push(
      `expected-checks.mjs: ${who} has reportedBy: ${JSON.stringify(check.reportedBy)} — the only recognised value is 'status' ` +
        `('check', the default, may also be spelled out on a \`when: 'always'\` registration).`,
    )
  }
  if (check.since !== undefined && (typeof check.since !== 'string' || !/^[\w.-]+\.ya?ml$/.test(check.since))) {
    out.push(
      `expected-checks.mjs: ${who} has since: ${JSON.stringify(check.since)} — it must be a bare workflow filename ` +
        `(e.g. 'queue-gate.yml'): the registration is owed only when the merge base has that file under .github/workflows/.`,
    )
  }
  if (check.when === undefined) {
    if (!Array.isArray(check.paths) || check.paths.length === 0) {
      out.push(
        `expected-checks.mjs: ${who} has no \`paths\` and no \`when\` — it is obliged on NO PR, so it is ` +
          `registered and enforces nothing. Give it a paths list or \`when: 'always'\`.`,
      )
    }
    return out
  }
  if (check.when === 'review-check') {
    // (2026-10-29) obliged only while REVIEW_CHECK mirrors ci.review_check: true; only the pipeline-guards status
    // that switch turns on may say so, or a typo'd copy on another check would un-oblige it whenever the switch is off.
    if (check.reportedBy !== 'status' || check.name !== 'Cross-model review') {
      out.push(
        `expected-checks.mjs: ${who} has when: 'review-check', which only the commit status "Cross-model review" ` +
          `(reportedBy: 'status') may carry — any other check under it is obliged on NO PR while ci.review_check is off.`,
      )
    }
  } else if (check.when !== 'always') {
    out.push(
      `expected-checks.mjs: ${who} has when: ${JSON.stringify(check.when)} — the recognised values are ` +
        `'always' and 'review-check' ('not-docs-only' was removed 2026-10-07: a docs-only PR now gets a green check, not a skipped one). ` +
        `An unknown value is treated as OBLIGED, so nothing is un-obliged by the typo, but it is not what you meant to write.`,
    )
  }
  if (check.paths !== undefined) {
    out.push(
      `expected-checks.mjs: ${who} sets both \`when\` and \`paths\`. They are alternatives — \`when\` obliges ` +
        `it on every PR, so a paths list beside it is dead and misleading. Delete one.`,
    )
  }
  return out
}

/**
 * Direction 7: for every PATH-obliged registration, its `paths` must equal the
 * workflow's `on.pull_request.paths`, and the workflow's `push.paths` (when it
 * has one) must equal its `pull_request.paths`. For an `always`
 * registration the check inverts: the workflow must have NO
 * `pull_request.paths` at all (a required check behind a path filter blocks every
 * PR outside the filter forever), and a registration that is neither is a finding
 * (registrationShapeProblems).
 *
 * Fail CLOSED: a workflow the reader refuses is a problem, never a skip. A
 * workflow that does not exist is left to Direction 2. Two checks registered
 * against one workflow (migration-replay.yml) are each compared on their own.
 *
 * `*.ts` in a workflow list is expanded to `rootTsFiles` (root-level tracked
 * .ts files) because matchesPath() in expected-checks.mjs understands only
 * `dir/**` and literals, so the registry enumerates them; workflow literals
 * that `*.ts` already covers are absorbed by the expansion.
 */
export function pathDriftProblems(checks, workflowBodiesByFile, rootTsFiles) {
  const problems = []
  const pushReported = new Set()
  for (const check of checks) {
    const shape = registrationShapeProblems(check)
    if (shape.length > 0) {
      problems.push(...shape)
      continue
    }
    const body = workflowBodiesByFile.get(check.workflow)
    if (body === undefined) continue
    const parsed = parseTriggerPaths(body)
    if (!parsed.ok) {
      problems.push(
        `expected-checks.mjs: cannot read the \`paths:\` lists of ${check.workflow} to compare them with ` +
          `"${check.name}" — ${parsed.reason}. The reader accepts only the plain block shape ` +
          `(see parseTriggerPaths) and refuses the rest rather than guessing; rewrite the workflow's ` +
          `trigger in that shape.`,
      )
      continue
    }
    const { pull_request: pr, push } = parsed.triggers
    if (check.when !== undefined) {
      // ALWAYS: the workflow must report on every PR, so any
      // `pull_request.paths` on it is the bug this registration kind exists to
      // forbid. (A `push.paths` is a free-standing cost lever and is not read.)
      if (pr !== undefined) {
        problems.push(
          `expected-checks.mjs registers "${check.name}" as when: '${check.when}', but ${check.workflow} has ` +
            `a \`pull_request.paths\` filter (${quoteList(pr)}). A required check behind a path filter never ` +
            `reports on a PR outside it, and branch protection then blocks that PR forever. Remove the filter ` +
            `from the workflow (skip cheaply at JOB level instead), or give the registration \`paths\`.`,
        )
      }
      continue
    }
    if (pr === undefined) {
      problems.push(
        `expected-checks.mjs registers "${check.name}" with ${check.paths.length} path(s), but ` +
          `${check.workflow} has no \`pull_request.paths\` — the workflow runs on every PR but the ` +
          `registry only obliges the listed paths. Either register it \`when: 'always'\` ` +
          `or align the two.`,
      )
      continue
    }

    const wfSet = expandWorkflowGlobs(pr, rootTsFiles)
    const regSet = new Set(check.paths)
    const onlyWf = sortedDiff(wfSet, regSet)
    const onlyReg = sortedDiff(regSet, wfSet)
    if (onlyWf.length > 0) {
      problems.push(
        `"${check.name}": ${check.workflow} triggers on pull_request.paths ${quoteList(onlyWf)} that ` +
          `expected-checks.mjs does not list — a PR touching only those would run the check without ` +
          `\`npm run merge\` knowing it was obliged. Add them to the registry entry.`,
      )
    }
    if (onlyReg.length > 0) {
      problems.push(
        `"${check.name}": expected-checks.mjs lists ${quoteList(onlyReg)} that ${check.workflow} does ` +
          `not trigger on — a PR touching only those would be blocked waiting for a check that never ` +
          `runs. Remove them from the registry entry (or add them to the workflow).`,
      )
    }

    if (push !== undefined && !pushReported.has(check.workflow)) {
      pushReported.add(check.workflow)
      const pushSet = expandWorkflowGlobs(push, rootTsFiles)
      const pushOnly = sortedDiff(pushSet, wfSet)
      const prOnly = sortedDiff(wfSet, pushSet)
      if (pushOnly.length > 0 || prOnly.length > 0) {
        problems.push(
          `${check.workflow}: push.paths and pull_request.paths differ — push only: ` +
            `${pushOnly.length > 0 ? quoteList(pushOnly) : '(none)'}; pull_request only: ` +
            `${prOnly.length > 0 ? quoteList(prOnly) : '(none)'}. The two lists are meant to be identical.`,
        )
      }
    }
  }
  return problems
}

// ── Direction 8: a `skipsDocsOnly` workflow still routes through the ONE classifier ──
//
// `skipsDocsOnly: true` in the registry is a promise about the WORKFLOW: its steps
// skip themselves exactly when isDocsOnly() (expected-checks.mjs) says docs-only
// and at no other time, while the JOB still reports success. That shape is the
// dangerous one — a skip wired wrong is a GREEN `Typecheck + Vitest` on a PR whose
// typecheck and tests never ran, and nothing downstream can tell. So the rule is
// not copied into shell: the workflow's `decide` step checks the BASE branch out
// and runs scripts/ci-docs-only.mjs, which imports isDocsOnly. This is the
// structural half of that guarantee — the workflow must
//   1. still run the CLI (a comment naming it does not count),
//   2. gate on `steps.<id>.outputs.run != 'false'` — NEVER `== 'true'`: an output
//      the decide step died before writing is '' and must RUN the suite, not skip
//      it into a green job,
//   3. define the step that gate names (`id: <id>`), and
//   4. put that gate on EVERY step after the decide step — one ungated step is not
//      a skip, it is a hole in the middle of one (and one gated step the wrong way
//      round is the failure above).
// The behavioural half (the CLI and the function agree on a table of inputs) is in
// scripts/__tests__/expected-checks-always-docs-only.test.ts.
//
// RAW text with whole-line comments dropped: the `node …/ci-docs-only.mjs` call
// sits inside a `run: |` block, which the structure walker blanks (a comment that
// names the script must not satisfy the check either). The CLI path may be
// prefixed (the base copy lives in `.base-classifier/`).
export const DOCS_ONLY_CLI = 'scripts/ci-docs-only.mjs'

// The steps of the job that owns step id `gateId`: [{ text, line }] in order, read
// by indentation (a `- ` at the indent of the first list item under `steps:`).
function stepsOfJobWithId(codeLines, gateId) {
  const idLine = new RegExp(`^\\s*(?:- )?id:\\s*${gateId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`)
  for (let i = 0; i < codeLines.length; i++) {
    if (!/^\s*steps:\s*$/.test(codeLines[i])) continue
    let first = i + 1
    while (first < codeLines.length && codeLines[first].trim() === '') first++
    if (first >= codeLines.length) continue
    const indent = codeLines[first].search(/\S/)
    if (!codeLines[first].slice(indent).startsWith('- ')) continue
    const steps = []
    let j = first
    for (; j < codeLines.length; j++) {
      const l = codeLines[j]
      if (l.trim() === '') continue
      const ind = l.search(/\S/)
      if (ind < indent) break
      if (ind === indent && l.slice(ind).startsWith('- ')) steps.push({ text: l, line: j + 1 })
      else if (steps.length > 0) steps[steps.length - 1].text += '\n' + l
    }
    if (steps.some((s) => s.text.split('\n').some((l) => idLine.test(l)))) return steps
  }
  return null
}

export function docsOnlySkipProblems(checks, workflowBodiesByFile) {
  const problems = []
  for (const check of checks) {
    if (check.skipsDocsOnly !== true) continue
    const body = workflowBodiesByFile.get(check.workflow)
    if (body === undefined) continue // Direction 2 owns a missing workflow
    const codeLines = body.split(/\r?\n/).filter((l) => !/^\s*#/.test(l))
    const code = codeLines.join('\n')
    const who = `"${check.name}" is registered skipsDocsOnly: true, but`
    // An INVOCATION, not a mention: the sparse-checkout list names the file too.
    if (!/\bnode\s+\S*scripts\/ci-docs-only\.mjs\b/.test(code)) {
      problems.push(
        `${who} ${check.workflow} never runs ${DOCS_ONLY_CLI}. ` +
          `The skip rule must be the shared classifier (isDocsOnly in expected-checks.mjs), not a copy in shell — ` +
          `a copy drifts and hides the suite from code PRs behind a green check.`,
      )
    }
    const wrong = /steps\.[\w-]+\.outputs\.run\s*==\s*'true'/.exec(code)
    if (wrong) {
      problems.push(
        `${who} ${check.workflow} gates on \`${wrong[0]}\`. An output the decide step never wrote reads as '' and would ` +
          `SKIP the suite into a green job; gate on \`steps.<id>.outputs.run != 'false'\` so only a positive docs-only ` +
          `answer skips.`,
      )
    }
    const gate = /steps\.([\w-]+)\.outputs\.run\s*!=\s*'false'/.exec(code)
    if (!gate) {
      problems.push(
        `${who} no step in ${check.workflow} reads \`steps.<id>.outputs.run != 'false'\` — the classifier's ` +
          `verdict is not wired to the steps it is meant to skip.`,
      )
      continue
    }
    const steps = stepsOfJobWithId(codeLines, gate[1])
    if (steps === null) {
      problems.push(
        `${who} ${check.workflow} gates on \`steps.${gate[1]}.outputs.run\` but no step has \`id: ${gate[1]}\` — ` +
          `the gate reads an output nothing writes, so it never skips (or the id was renamed and the skip is dead).`,
      )
      continue
    }
    const at = steps.findIndex((s) => s.text.split('\n').some((l) => new RegExp(`^\\s*(?:- )?id:\\s*${gate[1]}\\s*$`).test(l)))
    const gateExpr = `steps.${gate[1]}.outputs.run != 'false'`
    for (const s of steps.slice(at + 1)) {
      if (!s.text.includes(gateExpr)) {
        problems.push(
          `${who} the step at ${check.workflow}:${s.line} comes after the \`${gate[1]}\` step and is not gated on ` +
            `\`${gateExpr}\` — it would run on a docs-only PR (or, if it is meant to, say so by moving it above the decide step).`,
        )
      }
    }
  }
  return problems
}

/**
 * Root-level tracked `.ts` files, for expanding a workflow's `*.ts`.
 *
 * `runGit()` returns `git ls-files '*.ts'` output and `listCwd()` the cwd's
 * entries — both injected so the fallback is testable. Falls back to the
 * directory listing ONLY when git is absent (ENOENT) or the cwd is not a git
 * work tree (the end-to-end test copies the script into a bare temp dir). Any
 * other failure — dubious ownership, a permission error, a crashed git — is
 * rethrown: silently listing the cwd there would hand Direction 7 a different
 * file set than git's and turn a broken environment into a plausible answer.
 */
export function listRootTsFiles(runGit, listCwd) {
  try {
    return runGit()
      .trim()
      .split('\n')
      .filter((f) => f && !f.includes('/'))
  } catch (err) {
    const text = `${err?.stderr ?? ''}\n${err?.message ?? ''}`
    if (err?.code === 'ENOENT' || /not a git repository/i.test(text)) {
      return listCwd().filter((f) => f.endsWith('.ts'))
    }
    throw err
  }
}

// ── Directions 9–12: the merge queue ────────────────────────────────────────
//
// GitHub runs a merge-queue group's checks on the QUEUE COMMIT, under the `merge_group` event. A required check that
// does not trigger on it never reports there and the group waits forever; a job that DOES run there but nothing
// aggregates is a failure the queue neither sees nor can wait for. These four directions are the static half of the
// queue design (docs: the merge-queue plan, Task 10). They are active only while the queue is part of the repo
// (`queueModeActive`): with none of the queue files and no queue registration, lint:checks behaves exactly as before.
//
//   9.  REQUIRED REPORTING — every `when: 'always'` check-run registration has `merge_group` in its workflow; the
//       status registrations (pipeline-guards) are carried to the queue commit by queue-guards.yml, which must exist,
//       follow `Queue intake`, and queue-intake.yml must run on merge_group.
//   10. STATUS WRITERS — `statuses: write` / `write-all` only in pipeline-guards.yml and queue-guards.yml.
//   11. NOTHING UNAGGREGATED — every job of a merge_group workflow is a required check, is aggregated by one
//       (its `needs`, or a NON_GATING_JOBS leg of a workflow that has a required aggregator), or is `Queue intake` / `Queue sweep`.
//   12. TRUSTED INPUTS — queue-gate.yml has no workflow_dispatch and no other workflow has a job named `Queue gate`;
//       the script checkouts of its `decide` and `gate` jobs take the default branch (never the queue commit); the
//       base-sha decision checkouts of the called workflows keep their ref.
//
//   12d. THE SWEEP — queue-sweep.yml (the only job with `actions: write`, besides prod-smoke's artifact delete) triggers on
//       merge_group only, has one job with the exact `if:`, exact permissions, a default-branch sparse checkout, a
//       continue-on-error step and a short timeout; nothing needs or calls it; no other workflow may ask `actions: write`.
//
// Reading workflow structure here uses the same walker as the directions above (stripYamlNoise + parseWorkflowJobs),
// plus a small trigger reader, a flow-collection splitter and a step reader. Everything it cannot read is a FINDING.

/** How a registration's verdict reaches the merge gate: a check run (the default) or a commit status. */
export function reportedByOf(reg) {
  return reg.reportedBy ?? 'check'
}

const WF_DIR = '.github/workflows'
export const QUEUE_GATE_WORKFLOW = `${WF_DIR}/queue-gate.yml`
export const QUEUE_INTAKE_WORKFLOW = `${WF_DIR}/queue-intake.yml`
export const QUEUE_GUARDS_WORKFLOW = `${WF_DIR}/queue-guards.yml`
export const QUEUE_ACCEPTANCE_WORKFLOW = `${WF_DIR}/queue-gate-acceptance.yml`
export const QUEUE_SWEEP_WORKFLOW = `${WF_DIR}/queue-sweep.yml`
export const QUEUE_GATE_NAME = 'Queue gate'
export const QUEUE_INTAKE_NAME = 'Queue intake'
/** The sweep's job name: never required, never aggregated (Direction 11's registered exemption beside Queue intake's). */
export const QUEUE_SWEEP_NAME = 'Queue sweep'
/** The only workflows that may hold `actions: write` (Direction 12d tripwire): queue-sweep.yml cancels runs, prod-smoke.yml deletes an artifact. */
export const ACTIONS_WRITER_FILES = Object.freeze(['queue-sweep.yml', 'prod-smoke.yml'])
/** The exact `if:` of the sweep job (Direction 12d): a write-permission job that runs only on a merge_group event while the variable says dry or on. */
export const QUEUE_SWEEP_IF = "github.event_name == 'merge_group' && (vars.QUEUE_SWEEP == 'dry' || vars.QUEUE_SWEEP == 'on')"
/** The sweep job's permissions, exactly (Direction 12d). */
export const QUEUE_SWEEP_JOB_PERMISSIONS = Object.freeze({ contents: 'read', 'pull-requests': 'read', actions: 'write', checks: 'read' })
/** `env:` lines of the sweep step that carry the sweep's inputs, pinned (Direction 12d); QUEUE_SWEEP_TARGET is the trial's one-run switch. */
export const QUEUE_SWEEP_ENV = Object.freeze({
  OWN_RUN_ID: 'github.run_id',
  OWN_REF: 'github.event.merge_group.head_ref',
  OWN_SHA: 'github.event.merge_group.head_sha',
  QUEUE_SWEEP: 'vars.QUEUE_SWEEP',
  QUEUE_SWEEP_TARGET: 'vars.QUEUE_SWEEP_TARGET',
  QUEUE_SWEEP_LIMIT: 'vars.QUEUE_SWEEP_LIMIT',
})
/** The only workflows that may hold `statuses: write` (Direction 10). */
export const STATUS_WRITER_FILES = Object.freeze(['pipeline-guards.yml', 'queue-guards.yml'])
/**
 * Decision checkouts of the workflows Queue gate calls that must keep checking out the PR's BASE sha (Direction 12c):
 * they fetch the rule that decides, not the code under test, and pointing them at `inputs.sha` would let the change
 * under test rewrite its own rule. `id` is the step's `path:` (or its `name:` when it has no path).
 */
export const BASE_REF_CHECKOUTS = Object.freeze([{ file: 'datetime-webkit.yml', id: '.base-classifier' }])
const BASE_SHA_REF = 'github.event.pull_request.base.sha'
/** The only `ref:` expressions a trusted-script checkout of `decide` / `gate` may carry (Direction 12b). */
export const TRUSTED_SCRIPT_REFS = Object.freeze([
  'inputs.head && github.sha || github.event.repository.default_branch',
  'github.event.repository.default_branch',
])

/** True while the queue is part of this repo; the directions below are inert otherwise. */
export function queueModeActive(checks, workflowBodiesByFile) {
  return (
    checks.some((c) => c.workflow === QUEUE_GATE_WORKFLOW || c.since !== undefined) ||
    [QUEUE_GATE_WORKFLOW, QUEUE_INTAKE_WORKFLOW, QUEUE_GUARDS_WORKFLOW, QUEUE_ACCEPTANCE_WORKFLOW, QUEUE_SWEEP_WORKFLOW].some((p) =>
      workflowBodiesByFile.has(p),
    )
  )
}

/**
 * Split a flow collection (`{ a: 1, b: [x, y] }` or `[a, b]`) into its top-level items, quote- and nesting-aware.
 * Returns `{ items, rest }` (rest = text after the closing bracket) or null when it is not a balanced collection.
 */
function splitFlow(input) {
  const text = input.replace(/\s*\n\s*/g, ' ').trim()
  if (text[0] !== '{' && text[0] !== '[') return null
  const items = []
  let depth = 0
  let quote = null
  let cur = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      cur += c
      if (quote === '"' && c === '\\') cur += text[++i] ?? ''
      else if (c === quote) {
        if (quote === "'" && text[i + 1] === "'") cur += text[++i]
        else quote = null
      }
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      cur += c
    } else if (c === '{' || c === '[') {
      depth++
      if (depth > 1) cur += c
    } else if (c === '}' || c === ']') {
      depth--
      if (depth === 0) {
        if (cur.trim() !== '') items.push(cur.trim())
        return { items, rest: text.slice(i + 1).trim() }
      }
      cur += c
    } else if (c === ',' && depth === 1) {
      if (cur.trim() !== '') items.push(cur.trim())
      cur = ''
    } else {
      cur += c
    }
  }
  return null
}

/** `key: value` entries of a flow map's items; a bare item (`{ merge_group }`) is a key with an empty value. */
function flowEntries(items) {
  return items.map((item) => {
    const kv = splitKeyValue(item, 0)
    return kv ? [kv.key, kv.value] : [unquoteScalar(item), '']
  })
}

/**
 * The events a workflow's `on:` declares: `{ ok: true, events: Set<string> }`, or `{ ok: false, reason }` for anything
 * not read with certainty (a second `on:`, an anchor or merge key, a malformed flow collection). Reads the block map
 * (`on:` / `  merge_group:`), the block list, the flow map (`on: { merge_group: { types: [x] } }`), the flow list and
 * the plain scalar. Comments and block-scalar bodies are stripped first.
 */
export function parseWorkflowTriggers(body) {
  const lines = stripYamlNoise(body).split('\n')
  const starts = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line === '' || line[0] === ' ' || line[0] === '\t') continue
    const kv = splitKeyValue(line, 0)
    if (kv && kv.key === 'on') starts.push(i)
  }
  if (starts.length !== 1) {
    return { ok: false, reason: starts.length === 0 ? 'no top-level `on:` key' : '`on:` appears more than once at column 0' }
  }
  const at = starts[0]
  const head = splitKeyValue(lines[at], 0)
  let end = lines.length
  for (let j = at + 1; j < lines.length; j++) {
    if (lines[j] !== '' && lines[j][0] !== ' ' && lines[j][0] !== '\t') {
      end = j
      break
    }
  }
  const block = lines.slice(at + 1, end).filter((l) => l !== '')
  if (/<<[ \t]*:|(?:^|[\s:])[&*][A-Za-z_][\w-]*/.test([head.value, ...block].join('\n'))) {
    return { ok: false, reason: '`on:` uses a YAML anchor, alias or merge key' }
  }

  if (head.value !== '') {
    if (head.value[0] === '{' || head.value[0] === '[') {
      const flow = splitFlow([head.value, ...block.map((l) => l.trim())].join(' '))
      if (!flow || flow.rest !== '') return { ok: false, reason: '`on:` holds a flow collection that is not balanced' }
      const events =
        head.value[0] === '{' ? flowEntries(flow.items).map(([k]) => k) : flow.items.map((item) => unquoteScalar(item))
      return { ok: true, events: new Set(events) }
    }
    if (block.length > 0) return { ok: false, reason: '`on:` has a scalar value and an indented block' }
    return { ok: true, events: new Set([unquoteScalar(head.value)]) }
  }

  if (block.length === 0) return { ok: false, reason: '`on:` is empty' }
  const indent = block[0].search(/[^ \t]/)
  const events = new Set()
  for (const line of block) {
    const col = line.search(/[^ \t]/)
    if (col < indent) return { ok: false, reason: '`on:` block is indented inconsistently' }
    if (col !== indent) continue
    const text = line.trim()
    if (text === '-' || text.startsWith('- ')) {
      const item = text.slice(1).trim()
      if (item === '' || item[0] === '{' || item[0] === '[' || /:[ \t]/.test(item)) {
        return { ok: false, reason: '`on:` list holds an item that is not a plain event name' }
      }
      events.add(unquoteScalar(item))
      continue
    }
    const kv = splitKeyValue(line, indent)
    if (!kv) return { ok: false, reason: `\`on:\` block holds a line that is not an event: \`${text.slice(0, 40)}\`` }
    events.add(kv.key)
  }
  return { ok: true, events }
}

/** The workflow names a `workflow_run` trigger follows, or null when they cannot be read. */
function workflowRunTargets(body) {
  const lines = stripYamlNoise(body).split('\n')
  for (let i = 0; i < lines.length; i++) {
    const m = /(?:^|[\s{,])["']?workflows["']?[ \t]*:[ \t]*(.*)$/.exec(lines[i])
    if (!m) continue
    if (m[1].trim() !== '') {
      const flow = splitFlow(
        m[1].trim()[0] === '[' ? [m[1], ...lines.slice(i + 1, i + 6)].join(' ') : m[1],
      )
      if (!flow) return null
      return flow.items.map((item) => unquoteScalar(item))
    }
    const col = lines[i].search(/[^ \t]/)
    const names = []
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j] === '') continue
      const t = lines[j].trim()
      if (lines[j].search(/[^ \t]/) < col || !t.startsWith('-')) break
      names.push(unquoteScalar(t.slice(1).trim()))
    }
    return names
  }
  return null
}

// ── Job bodies: needs and steps ─────────────────────────────────────────────

const indentOf = (line) => line.search(/[^ \t]/)

/** Every job with its own (comment- and scalar-stripped) lines and the indent of its direct children. */
function jobBlocks(body) {
  const lines = stripYamlNoise(body).split('\n')
  const { jobs } = parseWorkflowJobs(body)
  return jobs.map((job) => {
    const at = job.line - 1
    const keyIndent = indentOf(lines[at])
    let end = lines.length
    for (let j = at + 1; j < lines.length; j++) {
      if (lines[j] !== '' && indentOf(lines[j]) <= keyIndent) {
        end = j
        break
      }
    }
    const inner = lines.slice(at + 1, end)
    const first = inner.find((l) => l !== '')
    return {
      key: job.key,
      reported: job.name ?? job.key,
      lines: inner,
      childIndent: first === undefined ? null : indentOf(first),
    }
  })
}

/** A direct child field of a job: `{ found, value, children }`; children = the deeper lines (and a same-indent dash list). */
function jobField(block, field) {
  if (block.childIndent === null) return { found: false, value: '', children: [] }
  for (let i = 0; i < block.lines.length; i++) {
    const line = block.lines[i]
    if (line === '' || indentOf(line) !== block.childIndent) continue
    const kv = splitKeyValue(line, block.childIndent)
    if (!kv || kv.key !== field) continue
    const children = []
    for (let j = i + 1; j < block.lines.length; j++) {
      const l = block.lines[j]
      if (l === '') continue
      const col = indentOf(l)
      if (col > block.childIndent || (col === block.childIndent && l.trim().startsWith('-') && kv.value === '')) children.push(l)
      else break
    }
    return { found: true, value: kv.value, children }
  }
  return { found: false, value: '', children: [] }
}

/** The job keys a job `needs`; null when the value cannot be read. */
function jobNeeds(block) {
  const f = jobField(block, 'needs')
  if (!f.found) return []
  if (f.value === '') {
    const out = []
    for (const l of f.children) {
      const t = l.trim()
      if (!t.startsWith('-')) return null
      out.push(unquoteScalar(t.slice(1).trim()))
    }
    return out
  }
  if (f.value[0] === '[') {
    const flow = splitFlow([f.value, ...f.children.map((l) => l.trim())].join(' '))
    return flow && flow.rest === '' ? flow.items.map((item) => unquoteScalar(item)) : null
  }
  // a plain job key only: a flow map, a list with no brackets or any other shape is not read
  return f.children.length === 0 && !/[\s,{}[\]]/.test(unquoteScalar(f.value)) ? [unquoteScalar(f.value)] : null
}

/**
 * A job's steps as `{ name, uses, with }` (strings, `with` a plain object), or null when the steps cannot be read
 * (a flow-style step, a flow `steps:`, an item that is not a mapping).
 */
function jobSteps(block) {
  const f = jobField(block, 'steps')
  if (!f.found) return []
  if (f.value !== '') return null
  const lines = f.children.filter((l) => l !== '')
  if (lines.length === 0) return []
  const itemIndent = indentOf(lines[0])
  const items = []
  for (const l of lines) {
    const col = indentOf(l)
    const t = l.trim()
    if (col === itemIndent && (t === '-' || t.startsWith('- '))) {
      items.push([' '.repeat(itemIndent) + ' ' + l.slice(itemIndent + 1)])
    } else if (col > itemIndent && items.length > 0) {
      items[items.length - 1].push(l)
    } else {
      return null
    }
  }
  const steps = []
  for (const item of items) {
    const first = item.find((l) => l.trim() !== '')
    if (first === undefined || first.trim()[0] === '{' || first.trim()[0] === '[') return null
    const keyIndent = indentOf(first)
    const step = { name: null, uses: null, with: {} }
    for (let i = 0; i < item.length; i++) {
      if (item[i].trim() === '' || indentOf(item[i]) !== keyIndent) continue
      const kv = splitKeyValue(item[i], keyIndent)
      if (!kv) return null
      if (kv.key === 'name') step.name = unquoteScalar(kv.value)
      else if (kv.key === 'uses') step.uses = unquoteScalar(kv.value)
      else if (kv.key === 'with') {
        if (kv.value[0] === '{') {
          const flow = splitFlow(kv.value)
          if (!flow || flow.rest !== '') return null
          for (const [k, v] of flowEntries(flow.items)) step.with[k] = v
        } else if (kv.value === '') {
          const kids = []
          for (let j = i + 1; j < item.length; j++) {
            if (item[j].trim() === '') continue
            if (indentOf(item[j]) <= keyIndent) break
            kids.push(item[j])
          }
          const wIndent = kids.length ? indentOf(kids[0]) : 0
          for (const k of kids) {
            if (indentOf(k) !== wIndent) continue
            const wkv = splitKeyValue(k, wIndent)
            if (!wkv) return null
            step.with[wkv.key] = wkv.value
          }
        } else {
          return null
        }
      }
    }
    steps.push(step)
  }
  return steps
}

const isCheckout = (step) => typeof step.uses === 'string' && /^actions\/checkout@/.test(step.uses)
const normRef = (value) =>
  unquoteScalar(value ?? '')
    .replace(/^\$\{\{\s*/, '')
    .replace(/\s*\}\}$/, '')
    .replace(/\s+/g, ' ')
    .trim()

// ── Direction 9 ─────────────────────────────────────────────────────────────

/**
 * Direction 9: required reporting reaches the queue commit.
 *  - every `when: 'always'` registration reported by a CHECK RUN needs `merge_group` in its workflow (reported
 *    names are matched on the queue commit, and a required check that never triggers there blocks the group forever);
 *  - a `when: 'always'` registration reported by a COMMIT STATUS (pipeline-guards) reaches the queue commit through
 *    queue-guards.yml (workflow_run on `Queue intake`), so that must exist, and queue-intake.yml must run on merge_group;
 *  - a `since:` file must exist.
 */
export function mergeGroupReportingProblems(checks, workflowBodiesByFile) {
  const problems = []
  const statusNames = []
  for (const check of checks) {
    if (check.since !== undefined && typeof check.since === 'string' && !workflowBodiesByFile.has(`${WF_DIR}/${check.since}`)) {
      problems.push(
        `Direction 9: "${check.name}" is registered with since: '${check.since}', but ${WF_DIR}/${check.since} does not exist.`,
      )
    }
    if (check.when !== 'always') continue
    if (reportedByOf(check) === 'status') {
      statusNames.push(check.name)
      continue
    }
    const body = workflowBodiesByFile.get(check.workflow)
    if (body === undefined) continue // Direction 2 owns a missing workflow
    const t = parseWorkflowTriggers(body)
    if (!t.ok) {
      problems.push(
        `Direction 9: ${check.workflow} — cannot read its triggers (${t.reason}), so it cannot be shown that "${check.name}" ` +
          `runs on merge_group. Fix the workflow or teach parseWorkflowTriggers its shape.`,
      )
    } else if (!t.events.has('merge_group')) {
      problems.push(
        `Direction 9: "${check.name}" is a required always-reported check (${check.workflow}) but the workflow has no ` +
          `\`merge_group:\` trigger — on a merge-queue commit it would never report and the group would wait forever. ` +
          `Add \`merge_group: { types: [checks_requested] }\` under \`on:\`.`,
      )
    }
  }
  if (statusNames.length > 0) {
    const guards = workflowBodiesByFile.get(QUEUE_GUARDS_WORKFLOW)
    const intake = workflowBodiesByFile.get(QUEUE_INTAKE_WORKFLOW)
    const list = statusNames.join(', ')
    if (guards === undefined) {
      problems.push(
        `Direction 9: ${QUEUE_GUARDS_WORKFLOW} is missing — the status checks (${list}) reach a queue commit only through ` +
          `that workflow, so a queue group would never see them.`,
      )
    } else {
      const t = parseWorkflowTriggers(guards)
      const targets = t.ok && t.events.has('workflow_run') ? workflowRunTargets(guards) : null
      if (!t.ok || !t.events.has('workflow_run') || targets === null || !targets.includes(QUEUE_INTAKE_NAME)) {
        problems.push(
          `Direction 9: ${QUEUE_GUARDS_WORKFLOW} must trigger on \`workflow_run\` of "${QUEUE_INTAKE_NAME}" ` +
            `(workflows: ["${QUEUE_INTAKE_NAME}"]) — it is how ${list} get posted on a queue commit.`,
        )
      }
    }
    if (intake === undefined) {
      problems.push(`Direction 9: ${QUEUE_INTAKE_WORKFLOW} is missing — ${QUEUE_GUARDS_WORKFLOW} has nothing to follow.`)
    } else {
      const t = parseWorkflowTriggers(intake)
      if (!t.ok || !t.events.has('merge_group')) {
        problems.push(`Direction 9: ${QUEUE_INTAKE_WORKFLOW} must trigger on \`merge_group\` (it is the run ${QUEUE_GUARDS_WORKFLOW} follows).`)
      }
    }
  }
  return problems
}

// ── Direction 10 ────────────────────────────────────────────────────────────

const STATUSES_WRITE = /(?:^|[\s{,])["']?statuses["']?[ \t]*:[ \t]*["']?write\b/m
const WRITE_ALL = /(?:^|[\s{,:])["']?write-all["']?(?=[\s,}]|$)/m

/**
 * Direction 10 (a tripwire): `statuses: write` and `write-all` appear only in the workflows that publish commit
 * statuses on purpose (pipeline-guards.yml, queue-guards.yml). A status is what branch protection and the merge audit
 * believe, so a third writer is a new way to say "green" and must be a deliberate edit of this list.
 */
export function statusWriterProblems(workflowBodiesByFile, allowedFiles = STATUS_WRITER_FILES) {
  const problems = []
  for (const [rel, body] of workflowBodiesByFile) {
    if (allowedFiles.includes(rel.split('/').pop())) continue
    const text = stripYamlNoise(body)
    if (STATUSES_WRITE.test(text) || WRITE_ALL.test(text)) {
      problems.push(
        `Direction 10: ${rel} grants \`statuses: write\` (or \`write-all\`). Only ${allowedFiles.join(' and ')} may post ` +
          `commit statuses; a third writer could post a green the merge gate and the merge audit would believe. ` +
          `Drop the permission, or add the workflow to STATUS_WRITER_FILES with a reason.`,
      )
    }
  }
  return problems
}

// ── Direction 11 ────────────────────────────────────────────────────────────

/**
 * Direction 11: nothing runs unaggregated on a queue commit. Every job of a workflow with a `merge_group` trigger is
 * (a) a branch-protection required check, (b) aggregated by one — in the `needs` (transitively) of a required job of the
 * same workflow, or a NON_GATING_JOBS leg of a workflow that has a required job — or (c) `Queue intake`. A failure in
 * anything else would be a red on the queue commit nobody waits for or reads.
 * `requiredChecks` is `ci.required_checks` of .claude/pipeline.yml (no network in lint).
 */
export function mergeGroupJobProblems(workflowBodiesByFile, requiredChecks, nonGatingJobs) {
  const problems = []
  const required = new Set(requiredChecks)
  for (const [rel, body] of workflowBodiesByFile) {
    const file = rel.split('/').pop()
    const t = parseWorkflowTriggers(body)
    if (!t.ok) {
      // A workflow whose `on:` cannot be read cannot be shown to avoid merge_group.
      if (/merge_group/.test(body)) {
        problems.push(`Direction 11: ${rel} mentions merge_group but its triggers cannot be read (${t.reason}).`)
      }
      continue
    }
    if (!t.events.has('merge_group')) continue
    const blocks = jobBlocks(body)
    const requiredKeys = blocks.filter((b) => required.has(b.reported)).map((b) => b.key)
    const needsOf = new Map()
    let unreadable = false
    for (const b of blocks) {
      const needs = jobNeeds(b)
      if (needs === null) {
        unreadable = true
        problems.push(`Direction 11: ${rel} job "${b.reported}" has a \`needs:\` that cannot be read.`)
      }
      needsOf.set(b.key, needs ?? [])
    }
    if (unreadable) continue
    const aggregated = new Set()
    const stack = [...requiredKeys]
    while (stack.length > 0) {
      for (const dep of needsOf.get(stack.pop()) ?? []) {
        if (!aggregated.has(dep)) {
          aggregated.add(dep)
          stack.push(dep)
        }
      }
    }
    for (const b of blocks) {
      if (required.has(b.reported)) continue
      if (aggregated.has(b.key)) continue
      if (rel === QUEUE_INTAKE_WORKFLOW && b.reported === QUEUE_INTAKE_NAME) continue
      // The sweep is its own file with no required job (a NON_GATING_JOBS entry would not count here) and is never aggregated
      // on purpose: its step is continue-on-error, so a broken sweeper never reddens a group. Direction 12d pins its shape.
      if (rel === QUEUE_SWEEP_WORKFLOW && b.reported === QUEUE_SWEEP_NAME) continue
      if (requiredKeys.length > 0 && nonGatingJobs.has(`${file}:${b.reported}`)) continue
      problems.push(
        `Direction 11: ${rel} job "${b.reported}" runs on merge_group but is not a required check (ci.required_checks), ` +
          `not aggregated by one (listed in a required job's \`needs\`), and not a NON_GATING_JOBS leg of a workflow with a ` +
          `required job. A red there would not stop the queue — and a job nobody reads is not a guard. Aggregate it into ` +
          `\`${QUEUE_GATE_NAME}\`, make it required, or stop it triggering on merge_group.`,
      )
    }
  }
  return problems
}

/** `ci.required_checks` must list the queue's aggregator whenever the queue is active. */
export function requiredChecksProblems(requiredChecks) {
  if (requiredChecks === null) {
    return ['Direction 11: .claude/pipeline.yml `ci.required_checks` could not be read (expected a one-line `[...]` list or a `- item` block), so it cannot be shown which merge_group jobs are required.']
  }
  return requiredChecks.includes(QUEUE_GATE_NAME)
    ? []
    : [`Direction 11: .claude/pipeline.yml ci.required_checks does not list "${QUEUE_GATE_NAME}" — the queue would merge without its aggregator.`]
}

/** Read `ci.required_checks` from .claude/pipeline.yml text: a flow list on one line, or a block list. null = unreadable. */
export function readRequiredChecks(pipelineYml) {
  const lines = stripYamlNoise(pipelineYml).split('\n')
  const hits = []
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === '' || indentOf(lines[i]) === 0) continue
    const kv = splitKeyValue(lines[i], indentOf(lines[i]))
    if (kv && kv.key === 'required_checks') hits.push(i)
  }
  if (hits.length !== 1) return null
  const at = hits[0]
  const kv = splitKeyValue(lines[at], indentOf(lines[at]))
  if (kv.value !== '') {
    const flow = kv.value[0] === '[' ? splitFlow(kv.value) : null
    return flow && flow.rest === '' ? flow.items.map((item) => unquoteScalar(item)) : null
  }
  const col = indentOf(lines[at])
  const out = []
  for (let j = at + 1; j < lines.length; j++) {
    if (lines[j] === '') continue
    const t = lines[j].trim()
    if (indentOf(lines[j]) < col || !t.startsWith('-')) break
    out.push(unquoteScalar(t.slice(1).trim()))
  }
  return out.length > 0 ? out : null
}

// ── Direction 12 ────────────────────────────────────────────────────────────

function checkoutId(step) {
  return step.with.path ? unquoteScalar(step.with.path) : (step.name ?? '(unnamed)')
}

/**
 * Direction 12: trusted inputs of `Queue gate`.
 *  (a) queue-gate.yml has no `workflow_dispatch` trigger, and no workflow other than queue-gate.yml has a job named
 *      exactly `Queue gate` (a dispatched or foreign run would carry the required name on a ref it chose);
 *  (b) in queue-gate.yml the `decide` and `gate` jobs take their script checkouts (the ones with `sparse-checkout:`) from
 *      the default branch: `ref` is exactly one of TRUSTED_SCRIPT_REFS — `inputs.head && github.sha ||
 *      github.event.repository.default_branch` (acceptance, whose check name is never required, proves the scripts that
 *      do not exist on main yet) or the bare default branch. Anything that can resolve to the queue commit on
 *      merge_group (`github.sha`, `inputs.sha`, `merge_group.head_sha`, no ref at all) is refused. `gate` may check
 *      out nothing else; `decide` may also check out the commit under test (no sparse-checkout) as data;
 *  (c) in the workflows Queue gate calls, the decision checkouts that use the PR's BASE sha keep that ref: the pinned
 *      BASE_REF_CHECKOUTS must exist unchanged, and when `baseBodies` (the default branch's copies) is given, every
 *      base-sha checkout in them must survive with the same id and ref in the current copy.
 */
export function queueGateTrustProblems(workflowBodiesByFile, { baseBodies = new Map() } = {}) {
  const problems = []
  const gateBody = workflowBodiesByFile.get(QUEUE_GATE_WORKFLOW)
  if (gateBody === undefined) {
    return [`Direction 12: ${QUEUE_GATE_WORKFLOW} is missing, but other queue workflows or registrations exist.`]
  }

  // (a)
  const t = parseWorkflowTriggers(gateBody)
  if (!t.ok) problems.push(`Direction 12: ${QUEUE_GATE_WORKFLOW} — cannot read its triggers (${t.reason}).`)
  else if (t.events.has('workflow_dispatch')) {
    problems.push(
      `Direction 12: ${QUEUE_GATE_WORKFLOW} has a \`workflow_dispatch\` trigger. A dispatched run's check would carry the ` +
        `required name "${QUEUE_GATE_NAME}" on whatever ref it ran at while its callees tested another sha. Dispatch ` +
        `${QUEUE_ACCEPTANCE_WORKFLOW} instead.`,
    )
  }
  for (const [rel, body] of workflowBodiesByFile) {
    if (rel === QUEUE_GATE_WORKFLOW) continue
    for (const b of jobBlocks(body)) {
      if (b.reported === QUEUE_GATE_NAME) {
        problems.push(
          `Direction 12: ${rel} job "${b.key}" is named exactly "${QUEUE_GATE_NAME}". Only ${QUEUE_GATE_WORKFLOW} may carry the ` +
            `required name; a second job with it could satisfy the required check from a run the queue never meant.`,
        )
      }
    }
  }

  // (b)
  const blocks = jobBlocks(gateBody)
  const decide = blocks.find((b) => b.key === 'decide')
  const gate = blocks.find((b) => b.reported === QUEUE_GATE_NAME)
  if (!gate) problems.push(`Direction 12: ${QUEUE_GATE_WORKFLOW} has no job named "${QUEUE_GATE_NAME}".`)
  for (const [label, block, allowData] of [
    ['decide', decide, true],
    ['gate', gate, false],
  ]) {
    if (!block) {
      if (label === 'decide') problems.push(`Direction 12: ${QUEUE_GATE_WORKFLOW} has no \`decide\` job.`)
      continue
    }
    const steps = jobSteps(block)
    if (steps === null) {
      problems.push(`Direction 12: ${QUEUE_GATE_WORKFLOW} job "${label}" — its steps cannot be read, so its checkouts cannot be shown to be trusted.`)
      continue
    }
    const checkouts = steps.filter(isCheckout)
    let trusted = 0
    for (const step of checkouts) {
      const isScript = step.with['sparse-checkout'] !== undefined
      if (!isScript) {
        if (!allowData) {
          problems.push(
            `Direction 12: ${QUEUE_GATE_WORKFLOW} job "${label}" step "${step.name ?? '(unnamed)'}" checks out the whole tree. ` +
              `The ${label} job runs scripts, so every checkout in it must be a sparse checkout of the default branch.`,
          )
        }
        continue
      }
      const ref = normRef(step.with.ref)
      if (TRUSTED_SCRIPT_REFS.includes(ref)) trusted++
      else {
        problems.push(
          `Direction 12: ${QUEUE_GATE_WORKFLOW} job "${label}" step "${step.name ?? '(unnamed)'}" takes its scripts from ` +
            `ref ${ref === '' ? '(none: the triggering sha — the queue commit on merge_group)' : `\`${ref}\``}. It must be ` +
            `\`${TRUSTED_SCRIPT_REFS[0]}\` — the default branch on merge_group — so a queued PR cannot rewrite the rule that decides its own group.`,
        )
      }
    }
    if (trusted === 0) {
      problems.push(`Direction 12: ${QUEUE_GATE_WORKFLOW} job "${label}" has no trusted script checkout (sparse, ref the default branch).`)
    }
  }

  // (c)
  const callees = [...stripYamlNoise(gateBody).matchAll(/uses:[ \t]*["']?\.\/\.github\/workflows\/([\w.-]+\.ya?ml)/g)].map((m) => m[1])
  const baseRefsOf = (body) => {
    const out = []
    for (const b of jobBlocks(body)) {
      const steps = jobSteps(b)
      if (steps === null) return null
      for (const s of steps.filter(isCheckout)) out.push({ id: checkoutId(s), ref: normRef(s.with.ref), step: s.name ?? checkoutId(s) })
    }
    return out
  }
  const current = new Map()
  for (const file of new Set(callees)) {
    const body = workflowBodiesByFile.get(`${WF_DIR}/${file}`)
    if (body === undefined) {
      problems.push(`Direction 12: ${QUEUE_GATE_WORKFLOW} calls ${file}, which does not exist.`)
      continue
    }
    const refs = baseRefsOf(body)
    if (refs === null) {
      problems.push(`Direction 12: ${WF_DIR}/${file} (called by Queue gate) has steps that cannot be read, so its base-sha checkouts cannot be shown to be intact.`)
      continue
    }
    current.set(file, refs)
  }
  for (const pin of BASE_REF_CHECKOUTS) {
    const refs = current.get(pin.file)
    if (refs === undefined) continue // not called, or already reported
    const hit = refs.find((r) => r.id === pin.id)
    if (!hit || hit.ref !== BASE_SHA_REF) {
      problems.push(
        `Direction 12: ${WF_DIR}/${pin.file} step "${pin.id}" must check out \`${BASE_SHA_REF}\` (the base branch's decision rule), ` +
          `but ${hit ? `its ref is \`${hit.ref}\`` : 'it is gone'}. Under Queue gate a called workflow must not let the code under test pick its own rule.`,
      )
    }
  }
  for (const [file, refs] of current) {
    const base = baseBodies.get(`${WF_DIR}/${file}`)
    if (base === undefined) continue
    const before = baseRefsOf(base)
    if (before === null) continue
    for (const b of before.filter((r) => r.ref === BASE_SHA_REF)) {
      const now = refs.find((r) => r.id === b.id)
      if (!now || now.ref !== BASE_SHA_REF) {
        problems.push(
          `Direction 12: ${WF_DIR}/${file} step "${b.step}" checked out \`${BASE_SHA_REF}\` on the default branch and no longer does ` +
            `(${now ? `now \`${now.ref}\`` : 'step gone'}).`,
        )
      }
    }
  }
  return problems
}

// ── Direction 12d: the queue sweep ──────────────────────────────────────────

const ACTIONS_WRITE = /(?:^|[\s{,])["']?actions["']?[ \t]*:[ \t]*["']?write\b/m

/**
 * Direction 12d (a tripwire, always on): `actions: write` appears only in ACTIONS_WRITER_FILES (queue-sweep.yml, which
 * cancels runs; prod-smoke.yml, which deletes an artifact). It lets a job cancel any run of the repository, so a third
 * holder is a new way to stop a required check and must be a deliberate edit of that list. `write-all` is Direction 10's.
 */
export function actionsWriterProblems(workflowBodiesByFile, allowedFiles = ACTIONS_WRITER_FILES) {
  const problems = []
  for (const [rel, body] of workflowBodiesByFile) {
    if (allowedFiles.includes(rel.split('/').pop())) continue
    if (ACTIONS_WRITE.test(stripYamlNoise(body))) {
      problems.push(
        `Direction 12d: ${rel} grants \`actions: write\`. Only ${allowedFiles.join(' and ')} may: it lets a job cancel any run ` +
          `of the repository (a required check included). Drop the permission, or add the workflow to ACTIONS_WRITER_FILES with a reason.`,
      )
    }
  }
  return problems
}

/** `{ key: value }` of a permissions block or flow map; null when it is not a plain map (a scalar such as read-all, an unreadable line). */
function permissionMap(value, children) {
  if (value !== '') {
    if (value[0] !== '{') return null
    const flow = splitFlow(value)
    if (!flow || flow.rest !== '') return null
    return Object.fromEntries(flowEntries(flow.items).map(([k, v]) => [k, unquoteScalar(v)]))
  }
  const out = {}
  for (const l of children) {
    if (l.trim() === '') continue
    const kv = splitKeyValue(l, indentOf(l))
    if (!kv) return null
    out[kv.key] = unquoteScalar(kv.value)
  }
  return out
}

const sameMap = (a, b) => {
  const [ka, kb] = [Object.keys(a ?? {}).sort(), Object.keys(b ?? {}).sort()]
  return a !== null && b !== null && ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k])
}

/** The workflow-level `permissions:` (column 0) as a map; null when absent or not a plain map. */
function workflowPermissions(body) {
  const lines = stripYamlNoise(body).split('\n')
  const at = lines.findIndex((l) => l !== '' && l[0] !== ' ' && l[0] !== '\t' && splitKeyValue(l, 0)?.key === 'permissions')
  if (at < 0) return null
  const head = splitKeyValue(lines[at], 0)
  const children = []
  for (let j = at + 1; j < lines.length; j++) {
    if (lines[j] !== '' && lines[j][0] !== ' ' && lines[j][0] !== '\t') break
    children.push(lines[j])
  }
  return permissionMap(head.value, children)
}

const normIf = (value) => normRef(value)

/**
 * Direction 12d: the shape of queue-sweep.yml, when it exists. It holds `actions: write` and runs on the queue commit's own
 * copy of the workflow, so everything that decides WHEN and WHAT it may do is pinned:
 *  - triggers: `merge_group` only (a PR event or a dispatch would reach the write token from a PR);
 *  - exactly one job `sweep`, with the exact QUEUE_SWEEP_IF, job permissions exactly QUEUE_SWEEP_JOB_PERMISSIONS, workflow
 *    permissions exactly `contents: read`, a short timeout (<= 5 min) and a `continue-on-error: true` step (a failed or
 *    timed-out sweeper must not add a red check to the live group's sha);
 *  - every checkout is a sparse checkout of the default branch with `persist-credentials: false` (the script is never the queue
 *    commit's own);
 *  - the sweep step passes its inputs through `env:` exactly as QUEUE_SWEEP_ENV (the target variable included);
 *  - no job of queue-gate.yml needs it, and no workflow calls it with `uses:` (it would inherit a caller's ceiling and event).
 */
export function queueSweepTrustProblems(workflowBodiesByFile) {
  const body = workflowBodiesByFile.get(QUEUE_SWEEP_WORKFLOW)
  if (body === undefined) return []
  const problems = []
  const where = `Direction 12d: ${QUEUE_SWEEP_WORKFLOW}`

  const t = parseWorkflowTriggers(body)
  if (!t.ok) problems.push(`${where} — cannot read its triggers (${t.reason}).`)
  else if (t.events.size !== 1 || !t.events.has('merge_group')) {
    problems.push(`${where} must trigger on \`merge_group\` only (found: ${[...t.events].join(', ') || 'none'}): its \`actions: write\` token must not be reachable from a PR event or a dispatch.`)
  }

  const wp = workflowPermissions(body)
  if (!sameMap(wp, { contents: 'read' })) problems.push(`${where} workflow-level permissions must be exactly \`contents: read\`.`)

  const blocks = jobBlocks(body)
  if (blocks.length !== 1 || blocks[0].key !== 'sweep') {
    problems.push(`${where} must define exactly one job, \`sweep\` (found: ${blocks.map((b) => b.key).join(', ') || 'none'}).`)
    return problems
  }
  const job = blocks[0]
  if (job.reported !== QUEUE_SWEEP_NAME) problems.push(`${where} job \`sweep\` must be named "${QUEUE_SWEEP_NAME}" (Direction 11 exempts exactly that name).`)

  const cond = jobField(job, 'if')
  if (!cond.found || normIf(cond.value) !== QUEUE_SWEEP_IF) {
    problems.push(
      `${where} job \`sweep\` must have exactly \`if: ${QUEUE_SWEEP_IF}\` (found: ${cond.found ? `\`${normIf(cond.value)}\`` : 'none'}): the write job runs only on merge_group and only while the variable says dry or on.`,
    )
  }
  const perms = jobField(job, 'permissions')
  const jobPerms = perms.found ? permissionMap(perms.value, perms.children) : null
  if (!sameMap(jobPerms, QUEUE_SWEEP_JOB_PERMISSIONS)) {
    problems.push(`${where} job \`sweep\` permissions must be exactly ${Object.entries(QUEUE_SWEEP_JOB_PERMISSIONS).map(([k, v]) => `${k}: ${v}`).join(', ')}.`)
  }
  const timeout = Number(jobField(job, 'timeout-minutes').value)
  if (!Number.isFinite(timeout) || timeout < 1 || timeout > 5) problems.push(`${where} job \`sweep\` needs \`timeout-minutes\` of at most 5 (found: ${jobField(job, 'timeout-minutes').value || 'none'}).`)

  const steps = jobSteps(job)
  if (steps === null) {
    problems.push(`${where} job \`sweep\` — its steps cannot be read, so its checkouts cannot be shown to be trusted.`)
  } else {
    const checkouts = steps.filter(isCheckout)
    if (checkouts.length === 0) problems.push(`${where} job \`sweep\` has no checkout of the default branch (it needs scripts/queue-sweep.mjs).`)
    for (const step of checkouts) {
      const ref = normRef(step.with.ref)
      if (step.with['sparse-checkout'] === undefined || ref !== 'github.event.repository.default_branch' || unquoteScalar(step.with['persist-credentials'] ?? '') !== 'false') {
        problems.push(
          `${where} checkout "${step.name ?? '(unnamed)'}" must be a sparse checkout with \`ref: \${{ github.event.repository.default_branch }}\` and \`persist-credentials: false\` ` +
            `(found ref ${ref === '' ? '(none: the queue commit)' : `\`${ref}\``}): the script that holds the cancel token must not come from the queue commit.`,
        )
      }
    }
  }

  // The sweep step: continue-on-error and the pinned env.
  const text = job.lines.map((l) => l.trim())
  const tolerant = text.filter((l) => l === 'continue-on-error: true').length
  if (tolerant < (steps?.length ?? 2)) problems.push(`${where} every step (the checkout too) must be \`continue-on-error: true\`: a failed checkout or a failed or timed-out sweeper must not add a red check to the live group's sha.`)
  for (const [key, expr] of Object.entries(QUEUE_SWEEP_ENV)) {
    if (!text.some((l) => normRef(l.replace(new RegExp(`^${key}:\\s*`), '')) === expr && l.startsWith(`${key}:`))) {
      problems.push(`${where} the sweep step must pass \`${key}: \${{ ${expr} }}\` in its env (the sweeper reads nothing else about its group).`)
    }
  }

  // Nothing aggregates or calls it.
  const gateBody = workflowBodiesByFile.get(QUEUE_GATE_WORKFLOW)
  if (gateBody !== undefined) {
    for (const b of jobBlocks(gateBody)) {
      if ((jobNeeds(b) ?? []).includes('sweep')) problems.push(`${where} is aggregated by queue-gate.yml job "${b.reported}" (needs: sweep): a sweeper failure would redden a required check.`)
    }
  }
  for (const [rel, other] of workflowBodiesByFile) {
    if (rel === QUEUE_SWEEP_WORKFLOW) continue
    if (/uses:[ \t]*["']?\.\/\.github\/workflows\/queue-sweep\.ya?ml/.test(stripYamlNoise(other))) {
      problems.push(`${where} is called by ${rel} (\`uses:\`): it must run on its own event, never under another workflow's permissions.`)
    }
  }
  return problems
}
