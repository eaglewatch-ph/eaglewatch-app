// scripts/lib/ci-allowance-run.mjs — I/O orchestration behind `npm run ci:allowance`.
// The decision is pure (ci-allowance.mjs); this file reads GitHub, asks it what to do, and
// (with --apply) does it. `gh` is injected so tests run without the network. Pure Node: the
// CLI runs from a `git archive` copy of scripts/ with no node_modules.
//
// Owner decision 2026-11-17: the four routed groups stay on Ubicloud all month; this tool is a watchdog (see ci-allowance.mjs).
// Safety: every lookup failure => nothing is changed (no label either), exit 1. Runner status is read BEFORE the issue lists
// (that order is what makes "add the hold label, then `ci:runner hosted all`" race-free). Apply runs THREE independent steps, each in
// its own try so one failing step never starves the others: (1) retire the old `switched` issues (the 12-01 deadline depends on
// it), (2) the runner action, (3) the credit action. Any failed step => phase 'apply', exit 1, the notice names every failed
// step and NO heartbeat is written (so the backup retries). The owner's hold (the hold label on ANY open issue) is decided in
// decide(); a held run always reports it in `held`, and in `notify` only while the hold blocks a move (adding a STALE HOLD line once it is over 24 h old).
//
// Two runners, one tool. The MAIN runner is the owner's Mac (launchd, every 3 h, `--apply --json`). The BACKUP is the
// scheduled GitHub workflow ci-allowance.yml (`--apply --json --standby=200`). A successful `--apply` run WITHOUT --standby
// records the time in the repo variable CI_ALLOWANCE_LAST_CHECK as its LAST step (the heartbeat; never on a dry run, a failed
// lookup, a failed or part-failed apply, or a standby run; a failed write changes neither the exit code nor the notify). A
// `--standby=<minutes>` run does every read-only lookup and the decision exactly as usual (so every backup run proves its
// token still works and a lookup failure still exits 1), then reads the heartbeat: FRESH (under that many minutes old) =>
// it writes NOTHING (no label, issue, runner variable, heartbeat) and exits 0; missing, unreadable, stale
// or future-dated => it acts exactly like a normal --apply run. Either runner that goes second sees the first one's work
// (the variables, the credit issue) and decides `none`, so nothing is done twice. If the two overlap, both may open a credit
// issue for the same month: the next run keeps the oldest and closes the others as duplicates.
import { RUNNER_GROUPS } from './runner-groups.mjs'
import { runCiRunner } from './ci-runner.mjs'
import {
  HEARTBEAT_VARIABLE, standbyState, monthStart,
  CONFIG, LABEL_SWITCHED, LABEL_WARNING, LABEL_HOLD, LABEL_CREDIT, decide, notifyText,
  warningIssueText, unreachableIssueText, creditIssueText, creditNotifyText, retireNotifyText, RETIRE_COMMENT, RETIRE_COMMENT_HELD,
  monthLabel, holdNotifyText, hostedGroups,
} from './ci-allowance.mjs'

export const ENTERPRISE = 'ianjamila-enterprise'
export const ORG = 'eaglewatch-ph'
export const REPO = 'eaglewatch-ph/eaglewatch'

// LABEL_SWITCHED is deliberately not here: it is no longer created, only read to retire the old issues.
export const LABELS = [
  { name: LABEL_WARNING, color: 'D93F0B', description: "ci:allowance could not move CI to Ubicloud (app not connected)" },
  { name: LABEL_HOLD, color: '0E8A16', description: 'ci:allowance will not move CI to Ubicloud while an open issue has this label' },
  { name: LABEL_CREDIT, color: '5319E7', description: 'ci:allowance: the Actions credit runs out this month; always-hosted jobs then bill cash' },
]

const MAX_INSTALL_PAGES = 10
const REPO_SCOPED = new Set(['variable', 'run', 'issue', 'label'])
/** Pin every repo-scoped gh call to REPO (no git checkout is needed) and resolve `{owner}/{repo}`. */
function scoped(gh) {
  return (args) => {
    const a = args.map((x) => String(x).replaceAll('{owner}/{repo}', REPO))
    if (REPO_SCOPED.has(a[0]) && !a.includes('--repo')) a.push('--repo', REPO)
    return gh(a)
  }
}

const parseJson = (text, what) => {
  try { return JSON.parse(text) } catch { throw new Error(`${what}: unreadable response`) }
}

class LookupError extends Error {}

function lookups({ gh, now }) {
  const need = (res, what) => { if (!res.ok) throw new LookupError(`${what}: ${(res.err || res.message || 'failed').trim().split('\n')[0]}`); return res.out }

  const y = now.getUTCFullYear(), m = now.getUTCMonth() + 1
  const billing = parseJson(need(gh(['api', `/enterprises/${ENTERPRISE}/settings/billing/usage?year=${y}&month=${m}`]), 'billing usage'), 'billing usage')
  if (!Array.isArray(billing?.usageItems)) throw new LookupError('billing usage: no usageItems in the response')

  const { publicRepos, unknownRepos } = repoVisibility(gh, billing.usageItems)

  const installations = []
  for (let page = 1; page <= MAX_INSTALL_PAGES; page++) {
    const inst = parseJson(need(gh(['api', `/orgs/${ORG}/installations?per_page=100&page=${page}`]), 'Ubicloud app check'), 'Ubicloud app check')
    if (!Array.isArray(inst?.installations)) throw new LookupError('Ubicloud app check: no installations in the response')
    installations.push(...inst.installations)
    if (inst.installations.length < 100 || installations.length >= Number(inst.total_count ?? 0)) break
  }
  // Connected only when an ACTIVE Ubicloud installation can serve this repository. Anything that
  // cannot be proven (suspended, repository selection that excludes or cannot be read) counts as NOT
  // connected: that fails toward the warning, never toward a switch that would strand every job.
  const ubicloud = installations.filter((i) => String(i.app_slug ?? '').toLowerCase().includes('ubicloud'))
  const notes = []
  let ubicloudConnected = false
  for (const i of ubicloud) {
    if (i.suspended_at) { notes.push(`Ubicloud app installation ${i.id ?? ''} is suspended`); continue }
    if (i.repository_selection === 'all') { ubicloudConnected = true; break }
    if (i.repository_selection === 'selected' && i.id != null && coversRepo(gh, i.id)) { ubicloudConnected = true; break }
    notes.push(`Ubicloud app installation ${i.id ?? ''} is limited to selected repositories and ${REPO} was not found among them (or the list could not be read)`)
  }
  if (ubicloud.length === 0) notes.push(`no Ubicloud app installation on ${ORG}`)

  return { billing, publicRepos, unknownRepos, ubicloudConnected, ubicloudNotes: ubicloudConnected ? [] : notes }
}

/**
 * Which repos in this month's Actions usage are public (GitHub does not bill them; they do not draw down the credit).
 * Only an explicit `public` answer counts. A failed or unclear lookup leaves the repo counted as private (usage is never
 * silently dropped) and lists it in unknownRepos; it never fails the run.
 */
function repoVisibility(gh, usageItems) {
  const repos = new Set()
  for (const it of usageItems) {
    if (String(it?.product ?? '').toLowerCase() !== 'actions' || !it?.organizationName || !it?.repositoryName) continue
    repos.add(`${it.organizationName}/${it.repositoryName}`)
  }
  const publicRepos = new Set(), unknownRepos = []
  for (const full of repos) {
    const res = gh(['api', `repos/${full}`, '--jq', '.visibility'])
    const v = res.ok ? String(res.out).trim().toLowerCase() : ''
    if (v === 'public') publicRepos.add(full.toLowerCase())
    else if (v !== 'private' && v !== 'internal') unknownRepos.push(full)
  }
  return { publicRepos, unknownRepos }
}

/** Positive membership read of a 'selected' installation's repositories; any failure => false. */
function coversRepo(gh, installationId) {
  for (let page = 1; page <= MAX_INSTALL_PAGES; page++) {
    const res = gh(['api', `/user/installations/${installationId}/repositories?per_page=100&page=${page}`])
    if (!res.ok) return false
    let body
    try { body = JSON.parse(res.out) } catch { return false }
    if (!Array.isArray(body?.repositories)) return false
    if (body.repositories.some((r) => String(r?.full_name ?? '').toLowerCase() === REPO)) return true
    if (body.repositories.length < 100) return false
  }
  return false
}

/** Parses the `ci:runner status` output lines (`CHECKS    label | hosted (<hosted label>)`). */
function parseRunners(lines) {
  const runners = {}
  for (const line of lines) {
    const mm = /^(\w+)\s+(\S+)/.exec(line)
    if (mm && RUNNER_GROUPS[mm[1]]) runners[mm[1]] = mm[2] === 'hosted' ? 'hosted' : mm[2]
  }
  const missing = Object.keys(RUNNER_GROUPS).filter((g) => !(g in runners))
  if (missing.length) throw new LookupError(`runner status: no value for ${missing.join(', ')}`)
  return runners
}

/** One plain line about the standby state (text mode). */
function standbyLine(s, apply) {
  if (s.fresh) return `standby: the main check ran ${s.ageMin} min ago (under ${s.thresholdMin}) — ${apply ? 'not acting' : 'a backup run would not act'}`
  return `standby: no recent main check (${s.reason}) — ${apply ? 'acting as the backup' : 'a backup run would act'}`
}

const issueNumberFrom = (out) => {
  const mm = /\/issues\/(\d+)/.exec(String(out))
  return mm ? Number(mm[1]) : null
}


/**
 * @param {{ argv: string[], gh: Function, now: Date, sleep: (ms:number)=>Promise<void>,
 *   out?: (s: string) => void, err?: (s: string) => void }} opts
 * @returns {Promise<{ code: 0|1|2, result?: object }>}
 */
export async function runCiAllowance({ argv, gh: rawGh, now, sleep, out = console.log, err = console.error }) {
  const flags = new Set(argv)
  const standbyArgs = argv.filter((a) => a.startsWith('--standby'))
  const unknown = argv.filter((a) => a !== '--apply' && a !== '--json' && !standbyArgs.includes(a))
  // --standby=<minutes>: an integer 1..1440, given once; a bare --standby, 0, a word or 1441 is a usage error.
  const standbyOk = standbyArgs.length === 0 || (standbyArgs.length === 1 && /^--standby=[1-9]\d{0,3}$/.test(standbyArgs[0]) && Number(standbyArgs[0].slice(10)) <= 1440)
  if (unknown.length || !standbyOk) { err('usage: ci:allowance [--apply] [--json] [--standby=<minutes 1-1440>]'); return { code: 2 } }
  const apply = flags.has('--apply'), json = flags.has('--json')
  const standbyMin = standbyArgs.length ? Number(standbyArgs[0].slice(10)) : null
  const gh = scoped(rawGh)

  const result = {
    ok: false, action: 'none', applied: false, usedUsd: null, includedUsd: CONFIG.includedUsd, pct: null,
    perDayUsd: null, projectedExhaustion: null, hoursToExhaustion: null, cashUsd: null, excludedUsd: null, excludedRepos: [], unknownRepos: [], ubicloudConnected: null, ubicloudNotes: [], held: null,
    runners: null, issue: null, creditAction: 'none', creditIssue: null, retired: [], unmarked: [], notify: '',
    standby: null, heartbeat: null,
    // Where a failed run stopped: 'lookup' (nothing was written yet) or 'apply' (writes may be partly made); null when it did not fail.
    phase: null,
  }
  const detail = []
  const labelErrors = [] // --apply: labels that could not be created (reported, never blocking)
  const finish = (code) => {
    if (labelErrors.length) {
      const msg = `could not create label(s) ${labelErrors.join('; ')} — create them by hand (see .github/workflows/README.md → Hold, resume and take over); the rest of the run went ahead`
      detail.push(`labels: ${msg}`)
      result.notify = `${result.notify} CI allowance: ${msg}.`.trim()
    }
    if (json) out(JSON.stringify(result))
    else {
      out(`action: ${result.action}${result.applied ? ' (applied)' : apply ? '' : ' (dry run — pass --apply to do it)'}`)
      out(`credit: ${result.creditAction}${result.creditIssue ? ` #${result.creditIssue}` : ''}`)
      if (result.usedUsd !== null) out(`used: $${result.usedUsd} of $${result.includedUsd} (${result.pct}%), about $${result.perDayUsd}/day, projected exhaustion ${result.cashUsd > 0 && result.usedUsd < result.includedUsd ? 'n/a, already billed beyond the credit' : result.projectedExhaustion ?? 'not this month'}`)
      if (result.ubicloudConnected !== null) out(`ubicloud app on ${ORG}: ${result.ubicloudConnected ? 'connected' : 'NOT connected'}`)
      if (result.standby) out(standbyLine(result.standby, apply))
      if (result.held) out(`hold: ${result.held}`)
      if (result.runners) out(`runners: ${Object.entries(result.runners).map(([g, v]) => `${g}=${v}`).join(' ')}`)
      for (const d of detail) out(d)
      if (result.notify) out(`notify: ${result.notify}`)
    }
    return { code, result }
  }
  const fail = (message) => {
    result.phase = 'lookup'
    result.notify = `CI allowance check failed — nothing was changed: ${message}`
    detail.push(`error: ${message}`)
    err(message)
    return finish(1)
  }

  let decision
  const createdAt = new Map() // issue number -> Date, to tell an earlier-month credit issue from this month's duplicate
  // Hours the hold issue has been open (its created time: the label-add time is not in the issue list); null when unknown.
  // The STALE line measures the OLDEST open hold: decide() names the first one listed (newest first), and a new hold must not hide an old one.
  let issuesSeen = []
  const oldestHold = () => {
    let best = null
    for (const i of issuesSeen) {
      if ((i.state ?? 'open').toLowerCase() !== 'open' || !(i.labels ?? []).some((l) => l?.name === LABEL_HOLD)) continue
      const t = createdAt.get(i.number)?.getTime()
      if (!Number.isFinite(t)) continue
      if (!best || t < best.t || (t === best.t && i.number < best.number)) best = { number: i.number, t }
    }
    return best ? { number: best.number, ageHours: (now.getTime() - best.t) / 3600000 } : null
  }
  try {
    const l = lookups({ gh, now })
    // Runner status BEFORE the issue lists: "add the hold label, then `ci:runner hosted all`" is race-free only in this order
    // (a status read after the lists could see the groups on GitHub-hosted but a hold list read before the label was added).
    const lines = [], errors = []
    const st = await runCiRunner({ argv: ['status'], gh, sleep, io: { log: (...x) => lines.push(x.join(' ')), error: (...x) => errors.push(x.join(' ')) } })
    if (st.code !== 0) throw new LookupError(`runner status: ${errors.join('; ').trim() || 'failed'}`)
    const runners = parseRunners(lines)

    const issues = []
    // The hold label can sit on any open issue, so it is queried on its own; an issue that carries two labels is listed
    // twice and kept once, with the labels of every listing merged (a hold added between two listings must still count). Credit issues are listed in every state (a hand-closed one must not be re-created this month).
    const queries = [[LABEL_SWITCHED, 'open'], [LABEL_WARNING, 'open'], [LABEL_HOLD, 'open'], [LABEL_CREDIT, 'all']]
    for (const [label, state] of queries) {
      const res = gh(['issue', 'list', '--label', label, '--state', state, '--limit', '100', '--json', 'number,title,createdAt,labels,state'])
      if (!res.ok) throw new LookupError(`issue list (${label}): ${(res.err || 'failed').trim().split('\n')[0]}`)
      for (const i of parseJson(res.out, `issue list (${label})`)) {
        const kept = issues.find((x) => x.number === i.number)
        if (kept) { for (const l of i.labels ?? []) if (!kept.labels.some((k) => k.name === l.name)) kept.labels.push(l) }
        else { createdAt.set(i.number, new Date(i.createdAt)); issues.push({ ...i, labels: [...(i.labels ?? [])], state: state === 'open' ? 'open' : String(i.state ?? 'open').toLowerCase() }) }
      }
    }
    issuesSeen = issues
    decision = decide({ usageItems: l.billing.usageItems, now, runners, ubicloudConnected: l.ubicloudConnected, issues, publicRepos: l.publicRepos })
    Object.assign(result, {
      ok: true, action: decision.action, usedUsd: decision.usage.usedUsd, pct: decision.usage.pct,
      perDayUsd: decision.usage.perDayUsd, projectedExhaustion: decision.usage.projectedExhaustion,
      hoursToExhaustion: decision.usage.hoursToExhaustion === null ? null : Math.round(decision.usage.hoursToExhaustion * 10) / 10,
      cashUsd: decision.usage.cashUsd, excludedUsd: decision.usage.excludedUsd, excludedRepos: decision.usage.excludedRepos, unknownRepos: l.unknownRepos, creditAction: decision.credit.action,
      ubicloudConnected: l.ubicloudConnected, runners,
    })
    if (l.unknownRepos.length) detail.push(`visibility: could not tell if these repos are public, so their usage is counted: ${l.unknownRepos.join(', ')}`)
    for (const n of l.ubicloudNotes) detail.push(`ubicloud: ${n}`)
    result.ubicloudNotes = l.ubicloudNotes
    // Reported on every run; the repeating notice only while the hold actually blocks a move.
    result.held = decision.held ?? null
    if (decision.held && decision.holdBlocking) result.notify = holdNotifyText(decision.usage, decision.heldIssue, decision.appMissing, oldestHold())
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e))
  }

  // Standby (the GitHub backup): the decision above is made as usual; now ask whether the main runner has checked recently.
  // A fresh heartbeat means nothing at all is written. Reading happens BEFORE any write (labels included).
  if (standbyMin !== null) {
    const hb = gh(['variable', 'get', HEARTBEAT_VARIABLE, '--json', 'value'])
    let value = null
    if (hb.ok) { try { value = JSON.parse(hb.out)?.value ?? null } catch { value = null } }
    result.standby = standbyState({ value, now, minutes: standbyMin })
    if (apply && result.standby.fresh) return finish(0)
  }

  // Every healthy --apply run (all lookups succeeded) makes sure the labels exist (idempotent `label create
  // --force`), so `ci-allowance:hold` can be used at any time. A failed lookup writes nothing, labels
  // included. A label failure is reported, never blocking.
  if (apply) {
    for (const l of LABELS) {
      const r = gh(['label', 'create', l.name, '--force', '--color', l.color, '--description', l.description])
      if (!r.ok) labelErrors.push(`${l.name} (${(r.err || r.message || 'failed').trim().split('\n')[0]})`)
    }
  }

  const { action, usage, credit, retireIssues, unmarkIssues } = decision
  // The heartbeat: the LAST step of an ok --apply run of the main runner (never a standby run). Failure is only reported.
  const finishOk = () => {
    if (apply && standbyMin === null && result.ok) {
      const hb = gh(['variable', 'set', HEARTBEAT_VARIABLE, '--body', now.toISOString()])
      if (hb.ok) result.heartbeat = 'written'
      else {
        result.heartbeat = 'failed'
        detail.push(`heartbeat: could not record the check time (${(hb.err || hb.message || 'failed').trim().split('\n')[0]}) — the backup may act early; nothing else is affected`)
        err(detail[detail.length - 1])
      }
    }
    return finish(0)
  }
  // Groups still on Ubicloud: the warning and unreachable issues name them (a missing app strands their queued jobs).
  const onUbicloud = Object.keys(RUNNER_GROUPS).filter((g) => !decision.hosted.includes(g))
  const idle = action === 'none' && credit.action === 'none' && retireIssues.length === 0 && unmarkIssues.length === 0 && credit.closeIssues.length === 0
  if (idle) return finishOk()
  if (!apply) {
    result.issue = decision.refreshIssue ?? decision.closeIssues[0] ?? null
    result.creditIssue = credit.issue
    result.retired = [...retireIssues]
    result.unmarked = [...unmarkIssues]
    return finish(0)
  }

  // ---- apply: three independent steps, each in its own try ----
  const quiet = { log: () => {}, error: (...x) => detail.push(x.join(' ')) }
  const step = (res, what) => { if (!res.ok) throw new Error(`${what}: ${(res.err || res.message || 'failed').trim().split('\n')[0]}`); return res.out }
  const closeIssue = (n, comment) => {
    step(gh(['issue', 'comment', String(n), '--body', comment]), `comment on #${n}`)
    step(gh(['issue', 'close', String(n)]), `close #${n}`)
  }
  const create = (text, label) => issueNumberFrom(step(gh(['issue', 'create', '--title', text.title, '--body', text.body, '--label', label]), 'create issue'))
  const start = monthStart(now)
  const failures = []
  const attempt = async (name, fn) => {
    try { await fn() } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      failures.push(`${name} (${msg})`)
      detail.push(`apply failed: ${name}: ${msg}`)
      err(detail[detail.length - 1])
    }
  }

  // 1. Retire the old `switched` issues FIRST: the 12-01 deadline depends on it, and a runner failure must not block it.
  await attempt('retire old issues', () => {
    for (const n of retireIssues) { closeIssue(n, RETIRE_COMMENT); result.retired.push(n) }
    for (const n of unmarkIssues) {
      step(gh(['issue', 'comment', String(n), '--body', RETIRE_COMMENT_HELD]), `comment on #${n}`)
      step(gh(['issue', 'edit', String(n), '--remove-label', LABEL_SWITCHED]), `unmark #${n}`)
      result.unmarked.push(n)
    }
  })

  // 2. The runner action.
  await attempt(`runner action ${action}`, async () => {
    if (action === 'switch-to-ubicloud') {
      for (const g of decision.groups) {
        const r = await runCiRunner({ argv: ['set', g, CONFIG.ubicloudLabel], gh, sleep, io: quiet })
        if (r.code !== 0) throw new Error(`could not set ${g} to Ubicloud (${detail.join('; ')}) — the next run retries; groups already moved stay moved`)
        result.runners[g] = CONFIG.ubicloudLabel
      }
      for (const w of decision.closeIssues) closeIssue(w, 'The Ubicloud app is connected and the runner groups are back on Ubicloud. Closing.')
      result.issue = decision.closeIssues[0] ?? null
    } else if (action === 'close-warning') {
      for (const n of decision.closeIssues) closeIssue(n, 'Resolved: the Ubicloud app is connected again. Closing.')
      result.issue = decision.closeIssues[0] ?? null
    } else if (action === 'blocked-not-connected' || action === 'ubicloud-unreachable') {
      const text = action === 'ubicloud-unreachable'
        ? unreachableIssueText(usage, now, CONFIG, result.ubicloudNotes, onUbicloud)
        : warningIssueText(usage, now, CONFIG, result.ubicloudNotes, decision.hosted, onUbicloud)
      if (decision.refreshIssue) {
        // title too: the open issue may have been written for the other situation (can't move vs already moved)
        step(gh(['issue', 'edit', String(decision.refreshIssue), '--title', text.title, '--body', text.body]), `refresh #${decision.refreshIssue}`)
        result.issue = decision.refreshIssue
      } else {
        result.issue = create(text, LABEL_WARNING)
      }
    }
  })

  // 3. The credit action.
  await attempt(`credit action ${credit.action}`, () => {
    const text = () => creditIssueText(usage, now, CONFIG, hostedGroups(result.runners))
    if (credit.action === 'warn-credit') result.creditIssue = create(text(), LABEL_CREDIT)
    else if (credit.action === 'refresh-credit') {
      const t = text()
      step(gh(['issue', 'edit', String(credit.issue), '--title', t.title, '--body', t.body]), `refresh #${credit.issue}`)
      result.creditIssue = credit.issue
    }
    // an issue from an earlier month is closed as such; one from this month is a duplicate of the kept one
    for (const n of credit.closeIssues) {
      const when = createdAt.get(n)
      closeIssue(n, when && when < start ? 'New month: the Actions credit has reset. Closing.' : `Duplicate of #${credit.issue ?? result.creditIssue}. Closing.`)
    }
  })

  if (failures.length) {
    result.ok = false
    result.phase = 'apply'
    result.notify = `CI allowance: apply FAILED part-way (${monthLabel(now)}) — failed step(s): ${failures.join('; ')} — check ${REPO} issues; the next run retries.`
    return finish(1)
  }
  result.applied = true
  const parts = []
  if (decision.held && decision.holdBlocking) parts.push(holdNotifyText(usage, decision.heldIssue, decision.appMissing, oldestHold()))
  else {
    const t = notifyText(action, usage, action === 'blocked-not-connected' || action === 'ubicloud-unreachable' ? result.issue : null, action === 'switch-to-ubicloud' ? decision.groups : decision.hosted)
    if (t) parts.push(t)
  }
  if (credit.action === 'warn-credit') parts.push(creditNotifyText(usage, result.creditIssue))
  if (result.retired.length) parts.push(retireNotifyText(result.retired))
  result.notify = parts.join(' ')
  return finishOk()
}
