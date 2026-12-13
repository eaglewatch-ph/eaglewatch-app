// scripts/lib/runner-policy.mjs — pure analysis behind `npm run lint:runner-policy`.
// Spec: docs/superpowers/specs/2026-10-08-ci-managed-runners-design.md §5.2–5.3.
// Input: Map<basename, yaml text> of every .github/workflows file. Output: findings
// (strings); empty = clean. Real YAML parsing (vendored js-yaml, JSON schema), so
// indentation tricks cannot hide a job; unparseable files are findings (fail closed).
import { parseYaml } from '../pipeline/lib/yaml.mjs'
import { RUNNER_GROUPS, REQUIRED_HOSTED, routedExpression, hostedLabel } from './runner-groups.mjs'

const HOSTED_LABEL = /^(ubuntu|windows|macos)-[\w.-]+$/
// pull-requests is READ only: checks.yml's docs-only `decide` step lists the PR's files.
const CEILING = {
  contents: new Set(['read', 'none']),
  issues: new Set(['write', 'read', 'none']),
  'pull-requests': new Set(['read', 'none']),
}
const ROUTED_ANY = /vars\.CI_RUNNER_/

const triggers = (doc) => {
  const on = doc?.on
  if (typeof on === 'string') return new Set([on])
  if (Array.isArray(on)) return new Set(on)
  return new Set(Object.keys(on ?? {}))
}
const routedGroupOf = (runsOn) =>
  Object.keys(RUNNER_GROUPS).find((g) => runsOn === routedExpression(g)) ?? null
// Rule 5 (2026-11-09): ubuntu-latest became Ubuntu 26.04, where Playwright 1.59 cannot
// install its browsers ("does not support chromium on ubuntu26.04-x64"), so every E2E
// run failed. A job that installs Playwright browsers names a pinned Linux label (or a
// routed group whose hosted fallback is pinned). Relax once Playwright supports 26.04.
// Blind spots (not judged): a runs-on object ({ group, labels }) or matrix expression,
// and a browser install hidden inside a `uses:` action rather than a `run:` step.
const installsPlaywright = (job) =>
  (Array.isArray(job?.steps) ? job.steps : []).some((s) => /\bplaywright\s+install\b/.test(String(s?.run ?? '')))
const PLAYWRIGHT_UNSUPPORTED = new Set(['ubuntu-latest', 'ubuntu-26.04', 'ubuntu-26.04-arm'])
const localCallee = (uses) => /^\.\/\.github\/workflows\/([\w.-]+\.ya?ml)$/.exec(String(uses ?? ''))?.[1] ?? null

export function runnerPolicyFindings(workflowsByFile) {
  const out = []
  const docs = new Map()
  for (const [file, text] of workflowsByFile) {
    try {
      docs.set(file, parseYaml(text))
    } catch (e) {
      out.push(`${file}: could not parse (${e.message}) — the runner policy cannot judge it`)
    }
  }

  const routedFiles = new Set()
  const routedJobs = new Map() // `${file}#${job}` -> group
  for (const [file, doc] of docs) {
    const on = triggers(doc)
    for (const [id, job] of Object.entries(doc?.jobs ?? {})) {
      const where = `${file} job '${id}'`
      if (job?.uses) continue // a caller; judged below against its callee
      const runsOn = job?.['runs-on']
      if (installsPlaywright(job)) {
        const group = typeof runsOn === 'string' ? routedGroupOf(runsOn) : null
        const effective = group ? [hostedLabel(group)] : typeof runsOn === 'string' ? [runsOn] : Array.isArray(runsOn) ? runsOn : []
        const bad = effective.find((l) => PLAYWRIGHT_UNSUPPORTED.has(l))
        if (bad) out.push(`${where}: installs Playwright browsers on ${bad} (Ubuntu 26.04, which Playwright 1.59 cannot install on) — pin ubuntu-24.04`)
      }
      if (typeof runsOn === 'string' && ROUTED_ANY.test(runsOn)) {
        const group = routedGroupOf(runsOn)
        if (!group) {
          out.push(`${where}: runs-on must be the exact form \${{ vars.CI_RUNNER_<GROUP> || '<the group\'s hosted label>' }} with a known group (got ${runsOn}; see runner-groups.mjs)`)
          continue
        }
        routedFiles.add(file)
        routedJobs.set(`${file}#${id}`, group)
        out.push(...ceilingProblems(where, job, on, doc))
        continue
      }
      const labels = typeof runsOn === 'string' ? [runsOn] : Array.isArray(runsOn) ? runsOn : null
      if (!labels || labels.length === 0 || !labels.every((l) => typeof l === 'string' && HOSTED_LABEL.test(l))) {
        out.push(`${where}: runs-on ${JSON.stringify(runsOn ?? null)} is not a GitHub-hosted label — route managed runners through vars.CI_RUNNER_<GROUP> only`)
      }
    }
  }

  // Callers of a reusable workflow that (directly or through further reusable workflows)
  // holds routed jobs: trust comes from the caller. Resolved TRANSITIVELY (Codex review
  // 2026-10-09): a pull_request_target caller → wrapper (workflow_call) → tap-target-measure.yml
  // chain reaches a managed runner just as surely as a direct call does.
  const managedFiles = new Set(routedFiles)
  for (let grew = true; grew; ) {
    grew = false
    for (const [file, doc] of docs) {
      if (managedFiles.has(file)) continue
      if (Object.values(doc?.jobs ?? {}).some((job) => managedFiles.has(localCallee(job?.uses)))) {
        managedFiles.add(file)
        grew = true
      }
    }
  }
  for (const [file, doc] of docs) {
    const on = triggers(doc)
    for (const [id, job] of Object.entries(doc?.jobs ?? {})) {
      const callee = localCallee(job?.uses)
      if (!callee || !managedFiles.has(callee)) continue
      if (on.has('pull_request_target')) out.push(`${file} job '${id}': a pull_request_target workflow calls ${callee}, which runs on managed runners`)
      if (job.secrets === 'inherit') out.push(`${file} job '${id}': secrets: inherit into ${callee}, which runs on managed runners`)
      else if (job.secrets !== undefined || referencesSecrets(job.with)) {
        out.push(`${file} job '${id}': passes a secret into ${callee}, which runs on managed runners`)
      }
    }
  }

  // Census, both directions.
  for (const [group, g] of Object.entries(RUNNER_GROUPS)) {
    for (const { file, job } of g.jobs) {
      const doc = docs.get(file)
      if (!doc?.jobs?.[job]) { out.push(`${file} job '${job}': missing — RUNNER_GROUPS.${group} names it`); continue }
      const got = routedJobs.get(`${file}#${job}`)
      if (!got) out.push(`${file} job '${job}': not routed — expected runs-on ${routedExpression(group)}`)
      else if (got !== group) out.push(`${file} job '${job}': routed through ${got}, expected ${group}`)
    }
  }
  // The other direction: a routed job that no group lists is invisible to `ci:runner -- hosted all
  // --requeue`, so in a managed-runner outage its queued runs stay stuck. A job listed under a
  // DIFFERENT group is already reported above as "routed through X, expected Y".
  const listedAnywhere = new Set(Object.values(RUNNER_GROUPS).flatMap((g) => g.jobs.map(({ file, job }) => `${file}#${job}`)))
  for (const [key, group] of routedJobs) {
    if (listedAnywhere.has(key)) continue
    const [file, job] = key.split('#')
    out.push(`${file} job '${job}': routed through ${group} but not listed — add { file: '${file}', job: '${job}' } to RUNNER_GROUPS.${group}.jobs in scripts/lib/runner-groups.mjs (else ci:runner --requeue skips it)`)
  }
  for (const { file, job } of REQUIRED_HOSTED) {
    const j = docs.get(file)?.jobs?.[job]
    if (!j) { out.push(`${file} job '${job}': missing — REQUIRED_HOSTED names it`); continue }
    if (routedJobs.has(`${file}#${job}`) || !HOSTED_LABEL.test(String(j['runs-on']))) {
      out.push(`${file} job '${job}': holds secrets and must stay on a literal GitHub-hosted label`)
    }
  }
  return out
}

// Any expression that names the `secrets` context at all — `secrets.X`, `secrets['X']`,
// `toJSON(secrets)` — not only the dot form (Codex recheck 2026-10-09: the index form slipped past).
// The expression body is read with a small scanner, not a regex: a quoted literal may hold `}`
// or `}}` (`format('{0}', secrets.X)` slipped past `[^}]*`), so quotes are skipped ('' is an
// escaped quote) and only an unquoted `}}` ends the expression. Contexts are case-insensitive
// in GitHub expressions, so `SECRETS.X` counts too. An unterminated expression is judged on
// everything after `${{` (fail closed).
const SECRETS_WORD = /\bsecrets\b/i
function expressionBodies(text) {
  const out = []
  for (let i = text.indexOf('${{'); i !== -1; i = text.indexOf('${{', i + 3)) {
    let j = i + 3
    let quoted = false
    let body = null
    for (; j < text.length; j++) {
      const c = text[j]
      if (quoted) {
        if (c === "'") {
          if (text[j + 1] === "'") j++
          else quoted = false
        }
      } else if (c === "'") quoted = true
      else if (c === '}' && text[j + 1] === '}') {
        body = text.slice(i + 3, j)
        break
      }
    }
    out.push(body ?? text.slice(i + 3))
  }
  return out
}
function stringLeaves(value, out = []) {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const v of value) stringLeaves(v, out)
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) stringLeaves(k, out), stringLeaves(v, out)
  return out
}
const referencesSecrets = (value) =>
  stringLeaves(value).some((s) => expressionBodies(s).some((body) => SECRETS_WORD.test(body)))

function ceilingProblems(where, job, on, doc) {
  const out = []
  if (on.has('pull_request_target')) out.push(`${where}: managed-runner jobs may not run under pull_request_target`)
  const p = job.permissions
  if (!p || typeof p !== 'object') {
    out.push(`${where}: needs explicit job-level permissions ⊆ { contents: read, issues: write, pull-requests: read } (got ${JSON.stringify(p ?? null)})`)
  } else {
    for (const [k, v] of Object.entries(p)) {
      if (k === 'id-token') out.push(`${where}: id-token is not allowed on managed runners`)
      else if (!CEILING[k]?.has(v)) out.push(`${where}: permission ${k}: ${v} exceeds the ceiling { contents: read, issues: write, pull-requests: read }`)
    }
  }
  if (referencesSecrets(job)) out.push(`${where}: references secrets.* — secret-bearing jobs stay on GitHub-hosted runners`)
  // Workflow-level env is inherited by every job in the file (Codex review 2026-10-09).
  if (referencesSecrets(doc?.env)) out.push(`${where}: the workflow-level env references secrets.*, which this job inherits — secret-bearing jobs stay on GitHub-hosted runners`)
  for (const s of job.steps ?? []) {
    if (/^actions\/checkout@/.test(String(s?.uses ?? '')) && s?.with?.['persist-credentials'] !== false) {
      out.push(`${where}: actions/checkout must set persist-credentials: false on managed runners`)
    }
  }
  return out
}
