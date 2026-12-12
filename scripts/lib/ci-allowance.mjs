// scripts/lib/ci-allowance.mjs — PURE decision logic for `npm run ci:allowance`.
// No I/O, no npm imports (the CLI runs from a `git archive` copy of scripts/ with no
// node_modules). Owner decision 2026-11-17 (reverses the 11-11 "hosted first" rule): the four routed
// runner groups stay on Ubicloud ALL month, so the Enterprise's included Actions credit pays for the jobs that must run
// on GitHub-hosted runners. This tool is a watchdog: it moves a group found on GitHub-hosted back to Ubicloud (unless an
// open issue carries the hold label), reports Ubicloud being unreachable, and warns when the credit is projected to run
// out. The credit is shared by every org in the enterprise, so the sum is taken over ALL orgs, except repos proven public (GitHub does not bill them).
import { RUNNER_GROUPS } from './runner-groups.mjs'

export const CONFIG = {
  includedUsd: 300,
  // The always-hosted jobs run about 1,100 min/day = about $6.6/day = about 200 USD a month plus about 20 USD macOS, so a normal
  // month ends near $220. $100 is reached around day 14 at that pace, so a projection from $100 up does not fire on
  // early-month noise, but it does fire within days if a group sits on GitHub-hosted (about $35/day).
  creditWarnAtUsd: 250,
  creditProjectFromUsd: 100,
  ubicloudLabel: 'ubicloud-standard-2-ubuntu-2404',
}
// LABEL_SWITCHED is no longer created: it is only read, to retire the issues the old switch left open.
export const LABEL_SWITCHED = 'ci-allowance:switched'
export const LABEL_WARNING = 'ci-allowance:warning'
export const LABEL_HOLD = 'ci-allowance:hold'
export const LABEL_CREDIT = 'ci-allowance:credit'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const DAY_MS = 86_400_000
const round2 = (n) => Math.round(n * 100) / 100

export const monthStart = (now) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
export const monthLabel = (now) => `${MONTHS[now.getUTCMonth()]} ${now.getUTCFullYear()}`
const isoDay = (d) => d.toISOString().slice(0, 10)
const fmtUsd = (n) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`

/**
 * Actions spend for the month, across all orgs. Only `product === 'actions'` counts
 * (the enterprise also bills seats — 'Enterprise Cloud' — which the Actions allowance
 * does not cover). `grossAmount` is the list price BEFORE the included-allowance discount,
 * i.e. how much of the allowance has been used. Items of a repo in `publicRepos` (a Set of "org/repo", lower case;
 * the caller found them public NOW) are skipped: GitHub does not bill public repos and their usage does not draw down the
 * credit. A repo not in the set is counted. Limit: only today's visibility is known, so usage a repo incurred while it was
 * still private, before it went public this month, is skipped too; billed cash above 0 (`cashUsd`) therefore also counts as
 * the credit being spent (creditLow, creditState). The skipped repos and their gross are reported (`excludedRepos`,
 * `excludedUsd`). `cashUsd` is what GitHub actually bills: the sum of `netAmount` over the
 * month's Actions items; if any of them has no numeric netAmount, it falls back to used minus the credit (never a guess).
 */
export function summarizeUsage(usageItems, now, config = CONFIG, publicRepos = new Set()) {
  const prefix = now.toISOString().slice(0, 7)
  let usedRaw = 0
  let netRaw = 0
  let netKnown = true
  let excludedRaw = 0
  const excluded = new Set()
  const days = new Set()
  for (const it of usageItems ?? []) {
    if (String(it?.product ?? '').toLowerCase() !== 'actions') continue
    const day = typeof it.date === 'string' ? it.date.slice(0, 10) : ''
    if (day && !day.startsWith(prefix)) continue
    const net = it.netAmount === null || it.netAmount === undefined || it.netAmount === '' ? NaN : Number(it.netAmount)
    if (Number.isFinite(net)) netRaw += net
    else netKnown = false
    const gross = Number(it.grossAmount)
    if (publicRepos.has(`${it.organizationName}/${it.repositoryName}`.toLowerCase())) {
      if (Number.isFinite(gross)) { excludedRaw += gross; excluded.add(`${it.organizationName}/${it.repositoryName}`) }
      continue
    }
    if (!Number.isFinite(gross)) continue
    usedRaw += gross
    if (day && gross > 0) days.add(day)
  }
  // perDayUsd divides by the days that HAVE usage, not by calendar days elapsed: billing
  // data lags by up to a day, and quiet days (weekends, no PRs) would drag a calendar
  // average down and push the projected date later. Dividing by active days is the
  // conservative choice — it can only make the exhaustion date earlier, never later.
  const perDayRaw = days.size > 0 ? usedRaw / days.size : 0
  const remaining = config.includedUsd - usedRaw
  let projectedExhaustion = null
  // Hours until the allowance is gone at that pace: 0 when nothing remains, null when there is no pace to project.
  // (Unlike projectedExhaustion this is a number even when the allowance lasts past the month's reset.)
  const hoursToExhaustion = remaining <= 0 ? 0 : perDayRaw > 0 ? (remaining / perDayRaw) * 24 : null
  if (remaining <= 0) projectedExhaustion = isoDay(now)
  else if (perDayRaw > 0) {
    const when = new Date(now.getTime() + (remaining / perDayRaw) * DAY_MS)
    const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
    projectedExhaustion = when < nextMonth ? isoDay(when) : null // null = lasts the month
  }
  return {
    usedUsd: round2(usedRaw),
    usedRaw,
    excludedUsd: round2(excludedRaw),
    excludedRepos: [...excluded].sort(),
    cashUsd: round2(netKnown ? Math.max(0, netRaw) : Math.max(0, usedRaw - config.includedUsd)),
    includedUsd: config.includedUsd,
    pct: round2((usedRaw / config.includedUsd) * 100),
    perDayUsd: round2(perDayRaw),
    projectedExhaustion,
    hoursToExhaustion,
  }
}

/**
 * Is the credit running low? From the fixed warn point ($250) always; from `creditProjectFromUsd` ($100) up only when the
 * credit is projected to run out THIS month (a credit that lasts until the reset never warns early). The $100 floor keeps
 * early-month noise (one busy day) from warning.
 */
export const creditLow = (usage, config = CONFIG) =>
  usage.cashUsd > 0 || usage.usedRaw >= config.creditWarnAtUsd || (usage.usedRaw >= config.creditProjectFromUsd && usage.projectedExhaustion !== null)

/**
 * Groups still on GitHub-hosted runners. `runners` maps group -> label | null/'hosted' (unset = hosted).
 * Any value that is not a `ubicloud-*` label (e.g. a pinned `ubuntu-24.04`) is GitHub-hosted too.
 */
export function hostedGroups(runners) {
  return Object.keys(RUNNER_GROUPS).filter((g) => {
    const v = runners?.[g]
    return !v || v === 'hosted' || !String(v).startsWith('ubicloud-')
  })
}

const hasLabel = (issue, label) => (issue.labels ?? []).some((l) => (typeof l === 'string' ? l : l?.name) === label)
const isOpen = (i) => (i.state ?? 'open').toLowerCase() === 'open'
const openWith = (issues, label) => (issues ?? []).filter((i) => isOpen(i) && hasLabel(i, label))
const oldestFirst = (a, b) => new Date(a.createdAt) - new Date(b.createdAt) || a.number - b.number

/**
 * Two independent decisions per run.
 *
 * RUNNER decision (`action`), in this order:
 *  1. a group on GitHub-hosted + an open issue carries the hold label: `none` with `holdBlocking` (the owner's outage
 *     hold). Exception: the app is missing and a group is still on a ubicloud-* label (a mixed state): that is
 *     `ubicloud-unreachable` (it moves nothing, so the hold is respected).
 *  2. a group on GitHub-hosted, app missing: `blocked-not-connected`.
 *  3. a group on GitHub-hosted: `switch-to-ubicloud` for exactly those groups (and close the unheld warning issues).
 *  4. app missing (no usage gate): `ubicloud-unreachable`.
 *  5. app connected + an unheld open warning issue: `close-warning`.
 *  6. otherwise `none`.
 * `retireIssues` = open `switched` issues without the hold label (comment + close); `unmarkIssues` = open `switched` issues
 * with the hold label (comment + remove the `switched` label; they stay open and keep holding). Both on every decision.
 * `held` / `heldIssue` are reported on every decision.
 *
 * CREDIT decision (`credit`), independent of the runner decision and of the hold. `issues` also carries CLOSED credit issues
 * (each with its `state`); every rule except the hand-closed one uses open issues only. Low (see creditLow): refresh the
 * oldest open unheld credit issue of this month (a held one only when it is the only one); none open but one closed this
 * month = `none` (the owner acknowledged it; never re-opened or re-created this month); otherwise `warn-credit`.
 * `closeIssues` = open unheld credit issues of earlier months plus this month's duplicates. Not low: earlier-month ones are
 * closed (`close-credit`). A credit issue that carries the hold label is never closed.
 * @param {{
 *   usageItems: object[], now: Date,
 *   runners: Record<string, string|null>,
 *   ubicloudConnected: boolean,
 *   issues: { number: number, createdAt: string, state?: string, labels: (string|{name:string})[] }[],
 *   config?: typeof CONFIG, publicRepos?: Set<string>,
 * }} input
 * @returns {{ action: 'none'|'switch-to-ubicloud'|'blocked-not-connected'|'ubicloud-unreachable'|'close-warning',
 *   usage: ReturnType<typeof summarizeUsage>, hosted: string[], groups: string[], closeIssues: number[], refreshIssue: number|null,
 *   retireIssues: number[], unmarkIssues: number[], held?: string, heldIssue?: number, holdBlocking?: boolean, appMissing?: boolean,
 *   credit: { action: 'none'|'warn-credit'|'refresh-credit'|'close-credit', issue: number|null, closeIssues: number[] } }}
 */
export function decide({ usageItems, now, runners, ubicloudConnected, issues, config = CONFIG, publicRepos }) {
  const usage = summarizeUsage(usageItems, now, config, publicRepos)
  const hosted = hostedGroups(runners)
  const start = monthStart(now)
  const earlier = (i) => new Date(i.createdAt) < start
  const warnOpen = openWith(issues, LABEL_WARNING)
  const unheld = (i) => !hasLabel(i, LABEL_HOLD)

  // The owner's hold: any open issue carries `ci-allowance:hold`. Computed once, independent of usage and runner
  // state, so it is always reported and never lost to a cleanup path.
  const held = openWith(issues, LABEL_HOLD)[0]
  const heldInfo = held
    ? {
        heldIssue: held.number,
        held: `issue #${held.number} carries the ${LABEL_HOLD} label — not moving CI back to Ubicloud until the label is removed or the issue is closed`,
      }
    : {}

  const switchedOpen = openWith(issues, LABEL_SWITCHED)
  const retireIssues = switchedOpen.filter(unheld).map((i) => i.number)
  const unmarkIssues = switchedOpen.filter((i) => !unheld(i)).map((i) => i.number)
  // Warning issues the tool may close: never one that carries the hold label.
  const closableWarn = warnOpen.filter(unheld)
  const refreshWarn = warnOpen[0]?.number ?? null

  // ---- credit decision ----
  const creditAll = (issues ?? []).filter((i) => hasLabel(i, LABEL_CREDIT))
  const creditOpen = creditAll.filter(isOpen)
  const oldCredit = creditOpen.filter((i) => earlier(i) && unheld(i)).sort(oldestFirst)
  const thisOpen = creditOpen.filter((i) => !earlier(i)).sort(oldestFirst)
  const thisOpenUnheld = thisOpen.filter(unheld)
  let credit
  if (creditLow(usage, config)) {
    const keep = thisOpenUnheld[0] ?? thisOpen[0] ?? null
    const dupes = thisOpenUnheld.filter((i) => i !== keep)
    const closeIssues = [...oldCredit, ...dupes].map((i) => i.number)
    if (keep) credit = { action: 'refresh-credit', issue: keep.number, closeIssues }
    else if (creditAll.some((i) => !isOpen(i) && !earlier(i))) credit = { action: closeIssues.length ? 'close-credit' : 'none', issue: null, closeIssues }
    else credit = { action: 'warn-credit', issue: null, closeIssues }
  } else {
    credit = { action: oldCredit.length ? 'close-credit' : 'none', issue: null, closeIssues: oldCredit.map((i) => i.number) }
  }

  const out = (action, extra = {}) => ({
    action, usage, hosted, groups: [], closeIssues: [], refreshIssue: null, retireIssues, unmarkIssues, credit, ...heldInfo, ...extra,
  })

  // ---- runner decision ----
  if (hosted.length > 0 && held) {
    if (!ubicloudConnected && hosted.length < Object.keys(RUNNER_GROUPS).length) return out('ubicloud-unreachable', { refreshIssue: refreshWarn })
    return out('none', { holdBlocking: true, appMissing: !ubicloudConnected })
  }
  if (hosted.length > 0 && !ubicloudConnected) return out('blocked-not-connected', { refreshIssue: refreshWarn })
  if (hosted.length > 0) return out('switch-to-ubicloud', { groups: hosted, closeIssues: closableWarn.map((i) => i.number) })
  if (!ubicloudConnected) return out('ubicloud-unreachable', { refreshIssue: refreshWarn })
  if (closableWarn.length > 0) return out('close-warning', { closeIssues: closableWarn.map((i) => i.number) })
  return out('none')
}

// ---- issue text (pure so it is testable) ------------------------------------------------

// GitHub billed cash although the counted usage is under the credit: a repo that is public now may have been private earlier this month
// and its usage is not counted, so "used so far" and a projection would contradict the bill.
const billedUncounted = (u) => u.cashUsd > 0 && u.usedRaw < u.includedUsd

const usageLines = (u, now) => [
  `- ${billedUncounted(u) ? 'Counted usage' : 'Used so far'}: ${fmtUsd(u.usedUsd)} of ${fmtUsd(u.includedUsd)} (${u.pct}%) in ${monthLabel(now)}, across every org in the enterprise (public repos left out).`,
  `- Pace: about ${fmtUsd(u.perDayUsd)} per day with CI activity.`,
  ...(u.excludedUsd > 0
    ? [billedUncounted(u)
      ? `- Not counted: ${fmtUsd(u.excludedUsd)} of usage in public repos (${u.excludedRepos.join(', ')}). A repo that is public now but was private earlier this month used the credit then, which can explain cash billed that the counted usage does not.`
      : `- Not counted: ${fmtUsd(u.excludedUsd)} of usage in public repos (${u.excludedRepos.join(', ')}); GitHub does not bill them. If one of them was private earlier this month, its usage then is not counted either.`]
    : []),
  ...(billedUncounted(u) ? [] : [u.projectedExhaustion ? `- Projected to run out: ${u.projectedExhaustion}.` : '- Projected to last the whole month.']),
]
const usedOf = (u) => `${fmtUsd(Math.round(u.usedUsd))} of ${fmtUsd(u.includedUsd)}`
const groupList = (gs) => (gs.length ? gs.join(', ') : 'none')

export const RETIRE_COMMENT = 'CI now stays on Ubicloud all month, so the Actions credit pays for the jobs that must run on GitHub-hosted runners. Nothing moves back on the 1st and this issue is no longer used (see .github/workflows/README.md, "Runners"). Closing.'
/** The same comment for an old issue labelled switched that carries the hold label: it stays open as the hold. */
export const RETIRE_COMMENT_HELD = RETIRE_COMMENT.replace(/ Closing\.$/, ` Kept open: it carries the ${LABEL_HOLD} label, so it keeps holding; only its ${LABEL_SWITCHED} label is removed.`)

export function warningIssueText(u, now, config = CONFIG, notes = [], hosted = [], onUbicloud = []) {
  return {
    title: "Can't move CI to Ubicloud — connect the Ubicloud app to eaglewatch-ph",
    body: [
      "## What's wrong",
      `CI is meant to stay on Ubicloud all month. Runner group(s) ${groupList(hosted)} are on GitHub-hosted runners, where they use the Actions credit (${fmtUsd(config.includedUsd)}) that the always-hosted jobs need, and the tool cannot move them back because the Ubicloud GitHub app is not installed on the eaglewatch-ph organisation (or is suspended, or cannot access the eaglewatch-ph/eaglewatch repository), so nothing was changed.`,
      ...(onUbicloud.length > 0 ? ['', `Groups still on Ubicloud (their jobs may sit Queued while the app is missing): ${onUbicloud.join(', ')}.`] : []),
      ...(notes.length > 0 ? ['', 'Why it does not count as connected:', ...notes.map((n) => `- ${n}`)] : []),
      '',
      '## Usage now',
      ...usageLines(u, now),
      '',
      '## How to fix it',
      '1. Sign in to the Ubicloud console.',
      '2. Open GitHub Runners.',
      '3. Connect the eaglewatch-ph GitHub organisation (install the app on it) and let it access the eaglewatch-ph/eaglewatch repository. Choose **All repositories**: a "selected repositories" installation usually cannot be verified with the owner\'s token, so it reads as not connected even when eaglewatch is in the list. A suspended installation does not count as connected either.',
      '',
      'The next scheduled check sees the app and moves the groups back to Ubicloud by itself, then closes this issue.',
    ].join('\n'),
  }
}

export function unreachableIssueText(u, now, config = CONFIG, notes = [], onUbicloud = []) {
  return {
    title: 'CI is on Ubicloud but the Ubicloud app no longer counts as connected — jobs may sit Queued',
    body: [
      "## What's wrong",
      `${onUbicloud.length > 0 ? `Runner group(s) ${onUbicloud.join(', ')} are set to Ubicloud` : 'Every CI job group is set to Ubicloud'}, but the Ubicloud GitHub app is no longer installed on the eaglewatch-ph organisation (or is suspended, or cannot access the eaglewatch-ph/eaglewatch repository). Jobs routed to Ubicloud may sit Queued with no runner.`,
      ...(notes.length > 0 ? ['', 'Why it does not count as connected:', ...notes.map((n) => `- ${n}`)] : []),
      '',
      '## Usage now',
      ...usageLines(u, now),
      '',
      '## What to do',
      '1. If checks sit Queued, follow the outage runbook in .github/workflows/README.md: **add the label `' + LABEL_HOLD + '` to an open issue (this one will do) first**, then run:',
      '```',
      'npm run ci:runner -- hosted all --requeue',
      '```',
      '2. Or reconnect the app: Ubicloud console, GitHub Runners, connect the eaglewatch-ph organisation with **All repositories**.',
      '',
      'The next scheduled check closes this issue once the app counts as connected again.',
    ].join('\n'),
  }
}

/** The three states of the credit watch: spent, projected to run out this month, or only past the fixed warn point. */
const creditState = (u) => (u.usedRaw >= u.includedUsd || u.cashUsd > 0 ? 'exhausted' : u.projectedExhaustion !== null ? 'projected' : 'threshold')

export function creditIssueText(u, now, config = CONFIG, hosted = []) {
  const state = creditState(u)
  const bills = 'real money ($0.006 a minute)'
  const means = {
    exhausted: billedUncounted(u)
      ? `GitHub has billed ${fmtUsd(u.cashUsd)} beyond the Actions credit (${fmtUsd(u.includedUsd)}) for ${monthLabel(now)}, so the credit is used up, although the counted usage is only ${fmtUsd(u.usedUsd)}: ${u.excludedUsd > 0 ? 'a repo that is public now may have been private earlier this month and used it, but that is not visible in these figures (check the billing page)' : 'the cause is not visible in these figures (check the billing page)'}. The CI jobs that always run on GitHub-hosted runners now bill ${bills}.`
      : `The Actions credit (${fmtUsd(u.includedUsd)}) is used up for ${monthLabel(now)}. The CI jobs that always run on GitHub-hosted runners now bill ${bills}.`,
    projected: `At this pace the Actions credit (${fmtUsd(u.includedUsd)}) runs out ${u.projectedExhaustion}. The credit pays only for the CI jobs that always run on GitHub-hosted runners; once it is gone they bill ${bills}.`,
    threshold: `The Actions credit (${fmtUsd(u.includedUsd)}) is nearly used up; at this pace it lasts the month. The credit pays only for the CI jobs that always run on GitHub-hosted runners; once it is gone they bill ${bills}.`,
  }[state]
  return {
    title: state === 'exhausted'
      ? billedUncounted(u)
        ? `Actions credit spent — ${fmtUsd(u.cashUsd)} billed beyond the credit (${monthLabel(now)})`
        : `Actions credit spent — ${usedOf(u)} used (${monthLabel(now)})`
      : `Actions credit running low — ${usedOf(u)} used (${monthLabel(now)})`,
    body: [
      '## What it means',
      means,
      '',
      '## Usage',
      ...usageLines(u, now),
      `- Billed beyond the credit so far: ${fmtUsd(u.cashUsd)}.`,
      '',
      '## Groups on GitHub-hosted runners now',
      groupList(hosted),
      '',
      '## What to check',
      '1. Run `npm run ci:runner -- status`. A group left on GitHub-hosted under a hold is the usual cause: remove the hold once Ubicloud is healthy.',
      '2. Otherwise the always-hosted jobs are just busier than usual: see "Keeping the bill down" in .github/workflows/README.md.',
      '',
      '## Closes by itself on the 1st',
      'When the credit resets on the 1st, the next scheduled check closes this issue.',
    ].join('\n'),
  }
}

/** An open hold older than this, with a group still on GitHub-hosted because of it, gets a STALE line in the notice (hold #2927 ran 5 days unnoticed, ~$335). */
export const HOLD_STALE_HOURS = 24

/** `oldestHold`: the OLDEST open hold ({ number, ageHours }); it can differ from `issueNumber` (the first open hold), and either one blocks the move back. */
export function holdNotifyText(u, issueNumber, appMissing = false, oldestHold = null) {
  const missing = appMissing ? ' The Ubicloud app is also not connected to eaglewatch-ph: connect it too, or the move cannot happen when the hold ends.' : ''
  const stale = oldestHold && oldestHold.ageHours !== null && oldestHold.ageHours > HOLD_STALE_HOURS
    ? ` STALE HOLD: #${oldestHold.number} has been open for ${Math.floor(oldestHold.ageHours)} h (over ${HOLD_STALE_HOURS} h) and billable hosted runs use up the Actions credit and may bill real money once the credit is spent — remove the label if the outage is over.`
    : ''
  return `CI allowance: runner groups are on GitHub-hosted runners and the automatic move back to Ubicloud is ON HOLD (label ${LABEL_HOLD} on #${issueNumber}) — remove the label to resume.${stale}${missing}`
}

export const retireNotifyText = (numbers) =>
  `CI allowance: old "CI moved to Ubicloud" issue${numbers.length === 1 ? '' : 's'} ${numbers.map((n) => `#${n}`).join(', ')} closed — CI now stays on Ubicloud all month and nothing moves back.`

export function creditNotifyText(u, issueNumber) {
  const used = usedOf(u)
  const ref = issueNumber ? ` (issue #${issueNumber})` : ''
  switch (creditState(u)) {
    case 'exhausted':
      if (billedUncounted(u)) return `Actions credit spent: ${fmtUsd(u.cashUsd)} billed beyond the ${fmtUsd(u.includedUsd)} credit this month, counted usage is only ${fmtUsd(Math.round(u.usedUsd))} ${u.excludedUsd > 0 ? 'and a repo that is public now may have been private earlier this month, which is not visible in these figures (check the billing page)' : 'and the cause is not visible in these figures (check the billing page)'}${ref}.`
      return `Actions credit spent (${used}) — the always-hosted CI jobs now bill real money ($0.006/min)${ref}.`
    case 'projected': return `Actions credit: ${used} used, projected to run out ${u.projectedExhaustion} — after that the always-hosted CI jobs bill real money ($0.006/min)${ref}.`
    default: return `Actions credit: ${used} used — projected to last the month at this pace, but little is left${ref}.`
  }
}

export function notifyText(action, u, issueNumber, groups = []) {
  const used = `${fmtUsd(Math.round(u.usedUsd))} of ${fmtUsd(u.includedUsd)}`
  const ref = issueNumber ? ` (issue #${issueNumber})` : ''
  switch (action) {
    case 'switch-to-ubicloud': return `CI runner group(s) ${groups.join(', ')} were on GitHub-hosted runners and are back on Ubicloud${ref}.`
    case 'blocked-not-connected': return `CI runner group(s) ${groups.join(', ')} are on GitHub-hosted runners and cannot move back to Ubicloud: connect the Ubicloud app to eaglewatch-ph${ref}.`
    case 'ubicloud-unreachable': return `CI is on Ubicloud (${used} used) but the Ubicloud app no longer counts as connected to eaglewatch-ph, so jobs may sit Queued — see the issue${ref} and the README outage runbook (hold label on any open issue, then ci:runner hosted all --requeue).`
    default: return ''
  }
}

// ---- the two runners: the Mac check (main) and the GitHub backup workflow ----
// Every successful `--apply` run WITHOUT --standby (the main runner, in practice the Mac) records the time in this repo
// variable. A `--standby=<minutes>` run (the GitHub backup) reads it and only acts when it is missing or older than that.
export const HEARTBEAT_VARIABLE = 'CI_ALLOWANCE_LAST_CHECK'
// The backup workflow runs every 3 hours and the Mac every 3 hours: 200 minutes is those 180 plus a margin for a late run,
// so a healthy Mac is never second-guessed and a sleeping one is covered within about 6 hours. The workflow passes this
// number literally (a test keeps the two equal).
export const BACKUP_STANDBY_MINUTES = 200
const HEARTBEAT_FUTURE_TOLERANCE_MIN = 5

/**
 * Is the main runner's heartbeat recent enough for the backup to stand by? Fails toward acting: a missing, empty,
 * unreadable or future-dated value (more than 5 minutes ahead: clock skew allowed, nothing more) is NOT fresh.
 * @param {{ value: unknown, now: Date, minutes: number }} p
 * @returns {{ fresh: boolean, heartbeatAt: string|null, ageMin: number|null, thresholdMin: number, reason: string }}
 */
export function standbyState({ value, now, minutes }) {
  const text = typeof value === 'string' ? value.trim() : ''
  const none = (reason, extra = {}) => ({ fresh: false, heartbeatAt: null, ageMin: null, thresholdMin: minutes, reason, ...extra })
  if (!text) return none('no heartbeat recorded')
  const at = Date.parse(text)
  if (!Number.isFinite(at)) return none('the heartbeat is not a readable date')
  const ageMin = (now.getTime() - at) / 60_000
  const base = { heartbeatAt: new Date(at).toISOString(), ageMin: Math.round(ageMin * 10) / 10, thresholdMin: minutes }
  if (ageMin < -HEARTBEAT_FUTURE_TOLERANCE_MIN) return { fresh: false, ...base, reason: 'the heartbeat is dated in the future' }
  if (ageMin >= minutes) return { fresh: false, ...base, reason: `the last main check was ${base.ageMin} min ago (over ${minutes})` }
  return { fresh: true, ...base, reason: `the last main check was ${base.ageMin} min ago (under ${minutes})` }
}
