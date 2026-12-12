import { describe, it, expect } from 'vitest'
import { decide, summarizeUsage, creditLow, CONFIG, LABEL_SWITCHED, LABEL_WARNING, LABEL_HOLD, LABEL_CREDIT, HEARTBEAT_VARIABLE, BACKUP_STANDBY_MINUTES, standbyState, notifyText, warningIssueText, unreachableIssueText, creditIssueText, creditNotifyText, holdNotifyText, retireNotifyText, RETIRE_COMMENT, RETIRE_COMMENT_HELD } from '../lib/ci-allowance.mjs'
import { runCiAllowance, LABELS } from '../lib/ci-allowance-run.mjs'

const NOW = new Date('2026-11-12T09:00:00Z')
const LATE = new Date('2026-11-30T20:00:00Z') // so a usage level can be "not projected to run out this month"
const UC = CONFIG.ubicloudLabel
const ALL_HOSTED = { CHECKS: null, LIGHT: null, DB: null, BROWSER: null }
const ALL_UBI = { CHECKS: UC, LIGHT: UC, DB: UC, BROWSER: UC }

const item = (date: string, gross: number, extra: Record<string, unknown> = {}) => ({
  date, product: 'actions', sku: 'actions_linux', quantity: 1, unitType: 'Minutes', pricePerUnit: 0.008,
  grossAmount: gross, discountAmount: 0, netAmount: gross, organizationName: 'eaglewatch-ph', repositoryName: 'eaglewatch', ...extra,
})
/** usage of `usd` spread over `days` days of November; like GitHub, the $300 credit is discounted and only the excess is net (billed), on the last day */
const usage = (usd: number, days = 1) => Array.from({ length: days }, (_, i) => {
  const last = i === days - 1, net = last ? Math.max(0, usd - 300) : 0
  return item(`2026-11-${String(i + 1).padStart(2, '0')}T00:00:00Z`, usd / days, { netAmount: net, discountAmount: usd / days - net })
})

const issue = (number: number, label: string, createdAt: string, state = 'open') => ({ number, createdAt, state, labels: [{ name: label }] })
const issueWith = (number: number, labels: string[], createdAt: string, state = 'open') => ({ number, createdAt, state, labels: labels.map((name) => ({ name })) })
const base = { now: NOW, runners: ALL_UBI, ubicloudConnected: true, issues: [] as ReturnType<typeof issue>[] }

describe('summarizeUsage', () => {
  it('sums Actions across both orgs and ignores non-Actions SKUs', () => {
    const items = [
      item('2026-11-01T00:00:00Z', 60, { organizationName: 'eaglewatch-ph' }),
      item('2026-11-01T00:00:00Z', 50, { organizationName: 'drmed-ph' }),
      item('2026-11-02T00:00:00Z', 100, { product: 'Enterprise Cloud', sku: 'enterprise_cloud_seat' }),
      item('2026-11-02T00:00:00Z', 40, { product: 'copilot' }),
    ]
    const s = summarizeUsage(items, NOW)
    expect(s.usedUsd).toBe(110)
    expect(s.pct).toBeCloseTo(36.67, 2)
  })
  it('per-day pace averages over days that have usage; projects the exhaustion date', () => {
    const s = summarizeUsage([item('2026-11-01T00:00:00Z', 30), item('2026-11-03T00:00:00Z', 30), item('2026-11-05T00:00:00Z', 0)], NOW)
    expect(s.perDayUsd).toBe(30) // 60 over the 2 days with usage
    // remaining 240 / 30 per day = 8 days after 2026-11-12
    expect(s.projectedExhaustion).toBe('2026-11-20')
  })
  it('projection is null when the month will not run out, and today when already over', () => {
    expect(summarizeUsage(usage(10, 10), NOW).projectedExhaustion).toBeNull()
    expect(summarizeUsage(usage(310), NOW).projectedExhaustion).toBe('2026-11-12')
    expect(summarizeUsage([], NOW)).toMatchObject({ usedUsd: 0, perDayUsd: 0, projectedExhaustion: null })
  })
  it('ignores items from another month', () => {
    expect(summarizeUsage([item('2026-10-31T00:00:00Z', 90), item('2026-11-01T00:00:00Z', 5)], NOW).usedUsd).toBe(5)
  })
  it('cashUsd is what is billed beyond the credit: 0 until $300, then the excess', () => {
    expect(summarizeUsage(usage(299.5), NOW).cashUsd).toBe(0)
    expect(summarizeUsage(usage(312.5), NOW).cashUsd).toBe(12.5)
  })
})

// 2026-11-19: a public repo (claude-pipeline) joined the enterprise. GitHub does not bill its Actions and it does not draw down the $300 credit.
const PUBLIC = new Set(['claude-pipeline/claude-pipeline'])
const pub = (date: string, gross: number) => item(date, gross, { organizationName: 'claude-pipeline', repositoryName: 'claude-pipeline', discountAmount: gross, netAmount: 0 })
const realMonth = () => [
  item('2026-11-01T00:00:00Z', 308.71, { discountAmount: 300.35, netAmount: 8.36 }), // private: $300 credit, then billed cash
  pub('2026-11-02T00:00:00Z', 84.85),
]
describe('summarizeUsage — public repos and billed cash', () => {
  it('a public repo gross is not counted as used credit (it showed $391.69 used when GitHub says $300)', () => {
    const s = summarizeUsage(realMonth(), NOW, CONFIG, PUBLIC)
    expect(s.usedUsd).toBe(308.71)
    expect(summarizeUsage([pub('2026-11-02T00:00:00Z', 84.85)], NOW, CONFIG, PUBLIC)).toMatchObject({ usedUsd: 0, perDayUsd: 0, hoursToExhaustion: null, projectedExhaustion: null })
  })
  it('a repo not in the public set stays counted (nothing is dropped unless it is proven public)', () => {
    expect(summarizeUsage(realMonth(), NOW, CONFIG, new Set()).usedUsd).toBe(393.56)
    expect(summarizeUsage(realMonth(), NOW).usedUsd).toBe(393.56)
  })
  it('cashUsd is the sum of netAmount GitHub bills ($8.36), not used minus $300 (that gave $91.69)', () => {
    expect(summarizeUsage(realMonth(), NOW, CONFIG, PUBLIC).cashUsd).toBe(8.36)
    expect(summarizeUsage(realMonth(), NOW).cashUsd).toBe(8.36)
  })
  it('billed cash above 0 means the credit is spent even when the repo that spent it is public now (it went public mid-month)', () => {
    // 310 gross used while private, 10 billed; the repo is public today, so its gross is skipped and used shows 0
    const items = [item('2026-11-01T00:00:00Z', 310, { organizationName: 'claude-pipeline', repositoryName: 'claude-pipeline', discountAmount: 300, netAmount: 10 })]
    const d = decide({ ...base, usageItems: items, publicRepos: PUBLIC })
    expect(d.usage).toMatchObject({ usedUsd: 0, cashUsd: 10, excludedUsd: 310, excludedRepos: ['claude-pipeline/claude-pipeline'] })
    expect(d.credit.action).toBe('warn-credit')
    const text = creditIssueText(d.usage, NOW, CONFIG, [])
    expect(text.body).toContain('used up')
    // the notice leads with the billed cash and the reason, and does not contradict itself with "$0 of $300 used" or a projection
    expect(text.title).toBe('Actions credit spent — $10 billed beyond the credit (Nov 2026)')
    expect(text.body).toMatch(/billed \$10 beyond the Actions credit/)
    expect(text.body).toMatch(/public now may have been private earlier this month.*not visible in these figures.*billing page/)
    expect(text.body).not.toMatch(/Projected to (last|run out)/)
    expect(text.body).not.toMatch(/GitHub does not bill them/)
    expect(text.body).not.toMatch(/Used so far/)
    expect(text.body).toContain('- Billed beyond the credit so far: $10.')
    expect(creditNotifyText(d.usage, 7)).toBe('Actions credit spent: $10 billed beyond the $300 credit this month, counted usage is only $0 and a repo that is public now may have been private earlier this month, which is not visible in these figures (check the billing page) (issue #7).')
    // the shared "Not counted" line is also in the warning and unreachable issues, which mention no bill
    for (const t of [warningIssueText(d.usage, NOW, CONFIG, [], ['LIGHT'], []), unreachableIssueText(d.usage, NOW, CONFIG, [], ['DB'])]) {
      expect(t.body).toMatch(/Not counted: \$310 of usage in public repos/)
      expect(t.body).not.toMatch(/bill above/)
    }
  })
  it('cash billed with counted usage under the credit and NO public repo left out does not blame a public repo (cause not visible in the figures)', () => {
    // gross 120, net 10, no public repo: the cause of the cash is not in these figures
    const items = [item('2026-11-01T00:00:00Z', 120, { discountAmount: 110, netAmount: 10 })]
    const d = decide({ ...base, usageItems: items })
    expect(d.usage).toMatchObject({ usedUsd: 120, cashUsd: 10, excludedUsd: 0 })
    const text = creditIssueText(d.usage, NOW, CONFIG, [])
    expect(text.title).toBe('Actions credit spent — $10 billed beyond the credit (Nov 2026)')
    expect(text.body).toMatch(/billed \$10 beyond the Actions credit/)
    expect(text.body).toMatch(/counted usage is only \$120/)
    expect(text.body).toMatch(/not visible in these figures.*billing page/)
    expect(text.body).not.toMatch(/public now|private earlier|Not counted/)
    expect(text.body).not.toMatch(/Projected to (last|run out)/)
    const notify = creditNotifyText(d.usage, 7)
    expect(notify).toMatch(/\$10 billed beyond the \$300 credit/)
    expect(notify).toMatch(/billing page/)
    expect(notify).not.toMatch(/public now|private earlier/)
  })
  it('cashUsd falls back to used minus the credit when any Actions item has no numeric netAmount', () => {
    const items = [item('2026-11-01T00:00:00Z', 312.5, { netAmount: undefined }), item('2026-11-02T00:00:00Z', 5, { netAmount: 5 })]
    expect(summarizeUsage(items, NOW).cashUsd).toBe(17.5)
  })
})

describe('summarizeUsage — hoursToExhaustion (#1849)', () => {
  it('is remaining / pace * 24; 0 when nothing remains; null without a pace', () => {
    expect(summarizeUsage(usage(240, 6), NOW).hoursToExhaustion).toBe(36) // $40 a day, $60 left
    expect(summarizeUsage(usage(300, 6), NOW).hoursToExhaustion).toBe(0)
    expect(summarizeUsage(usage(310), NOW).hoursToExhaustion).toBe(0)
    expect(summarizeUsage([], NOW).hoursToExhaustion).toBeNull()
  })
  it('is a number even when the allowance lasts the month, while projectedExhaustion stays null', () => {
    const s = summarizeUsage(usage(10, 10), NOW)
    expect(s.projectedExhaustion).toBeNull()
    expect(s.hoursToExhaustion).toBeGreaterThan(36)
  })
  it('CONFIG is exactly the reserve figures, with the switch-era keys gone', () => {
    expect(CONFIG).toEqual({ includedUsd: 300, creditWarnAtUsd: 250, creditProjectFromUsd: 100, ubicloudLabel: 'ubicloud-standard-2-ubuntu-2404' })
  })
})

describe('decide — runner watchdog', () => {
  it('nothing hosted, app connected, $0–$400 used → none, no credit action below $100', () => {
    for (const usd of [0, 50, 99.99, 150, 250, 300, 400]) {
      const d = decide({ ...base, usageItems: usd === 0 ? [] : usage(usd, 12), now: LATE })
      expect(d.action, `$${usd}`).toBe('none')
      expect(d.groups).toEqual([])
      expect(d.closeIssues).toEqual([])
      if (usd < 100) expect(d.credit.action, `$${usd}`).toBe('none')
    }
  })
  it('one group hosted, connected → switch-to-ubicloud for exactly that group, closes an unheld warning', () => {
    const d = decide({ ...base, usageItems: usage(10), runners: { ...ALL_UBI, LIGHT: null }, issues: [issue(7, LABEL_WARNING, '2026-11-10T00:00:00Z'), issue(8, LABEL_WARNING, '2026-11-11T00:00:00Z')] })
    expect(d.action).toBe('switch-to-ubicloud')
    expect(d.groups).toEqual(['LIGHT'])
    expect(d.closeIssues).toEqual([7, 8])
  })
  it('BROWSER pinned to ubuntu-24.04 counts as hosted and is moved', () => {
    const d = decide({ ...base, usageItems: usage(10), runners: { ...ALL_UBI, BROWSER: 'ubuntu-24.04' } })
    expect(d).toMatchObject({ action: 'switch-to-ubicloud', groups: ['BROWSER'] })
  })
  it('every group hosted moves all four, whatever the usage', () => {
    expect(decide({ ...base, usageItems: [], runners: ALL_HOSTED }).groups).toEqual(['CHECKS', 'LIGHT', 'DB', 'BROWSER'])
  })
  it('hosted + hold on a standalone issue → none, holdBlocking, held reported; credit decision still made', () => {
    const d = decide({ ...base, usageItems: usage(280), runners: ALL_HOSTED, issues: [issueWith(12, [LABEL_HOLD], '2026-11-10T00:00:00Z')] })
    expect(d).toMatchObject({ action: 'none', holdBlocking: true, appMissing: false, heldIssue: 12, groups: [] })
    expect(d.held).toMatch(/issue #12 carries the ci-allowance:hold label/)
    expect(d.credit).toMatchObject({ action: 'warn-credit', issue: null })
  })
  it('a CLOSED hold issue is not a hold', () => {
    const d = decide({ ...base, usageItems: usage(10), runners: ALL_HOSTED, issues: [issueWith(12, [LABEL_HOLD], '2026-11-10T00:00:00Z', 'closed')] })
    expect(d.action).toBe('switch-to-ubicloud')
    expect(d.held).toBeUndefined()
  })
  it('hosted + hold + app missing (every group hosted) → none, flagged as app missing', () => {
    const d = decide({ ...base, usageItems: usage(10), ubicloudConnected: false, runners: ALL_HOSTED, issues: [issueWith(12, [LABEL_HOLD], '2026-11-10T00:00:00Z')] })
    expect(d).toMatchObject({ action: 'none', holdBlocking: true, appMissing: true })
  })
  it('a hold with every group on Ubicloud is reported but blocks nothing', () => {
    const d = decide({ ...base, usageItems: usage(10), issues: [issueWith(12, [LABEL_HOLD], '2026-11-10T00:00:00Z')] })
    expect(d).toMatchObject({ action: 'none', heldIssue: 12 })
    expect(d.holdBlocking).toBeUndefined()
  })
  it('hosted + app missing → blocked-not-connected, refreshes an open warning issue instead of opening a second', () => {
    const d = decide({ ...base, usageItems: usage(10), runners: { ...ALL_UBI, DB: null }, ubicloudConnected: false, issues: [issue(7, LABEL_WARNING, '2026-11-10T00:00:00Z')] })
    expect(d).toMatchObject({ action: 'blocked-not-connected', refreshIssue: 7, groups: [], hosted: ['DB'] })
    expect(decide({ ...base, usageItems: usage(10), runners: ALL_HOSTED, ubicloudConnected: false }).refreshIssue).toBeNull()
  })
  it('all on Ubicloud + app missing at $10 → ubicloud-unreachable', () => {
    const d = decide({ ...base, usageItems: usage(10), ubicloudConnected: false })
    expect(d).toMatchObject({ action: 'ubicloud-unreachable', refreshIssue: null, groups: [] })
  })
  it('all on Ubicloud + app missing + hold → still ubicloud-unreachable (a hold must not hide a stranded queue)', () => {
    const d = decide({ ...base, usageItems: usage(10), ubicloudConnected: false, issues: [issueWith(5, [LABEL_WARNING, LABEL_HOLD], '2026-11-10T00:00:00Z')] })
    expect(d).toMatchObject({ action: 'ubicloud-unreachable', heldIssue: 5, refreshIssue: 5 })
    expect(d.holdBlocking).toBeUndefined()
  })
  it('some groups hosted + some on Ubicloud + app missing + hold → ubicloud-unreachable, nothing moved, held reported', () => {
    const d = decide({ ...base, usageItems: usage(10), ubicloudConnected: false, runners: { ...ALL_UBI, DB: null }, issues: [issueWith(12, [LABEL_HOLD], '2026-11-10T00:00:00Z')] })
    expect(d).toMatchObject({ action: 'ubicloud-unreachable', groups: [], closeIssues: [], heldIssue: 12 })
    expect(d.holdBlocking).toBeUndefined()
  })
  it('an unreachable app refreshes the open warning issue, held or not, and never closes it', () => {
    const d = decide({ ...base, usageItems: usage(285, 12), now: LATE, ubicloudConnected: false, issues: [issue(7, LABEL_WARNING, '2026-11-10T00:00:00Z')] })
    expect(d).toMatchObject({ action: 'ubicloud-unreachable', refreshIssue: 7, closeIssues: [] })
  })
  it('connected again → close-warning; a held warning issue is never closed', () => {
    const d = decide({ ...base, usageItems: usage(10), issues: [issue(7, LABEL_WARNING, '2026-11-10T00:00:00Z'), issueWith(9, [LABEL_WARNING, LABEL_HOLD], '2026-11-10T00:00:00Z')] })
    expect(d).toMatchObject({ action: 'close-warning', closeIssues: [7], heldIssue: 9 })
    const onlyHeld = decide({ ...base, usageItems: usage(10), issues: [issueWith(9, [LABEL_WARNING, LABEL_HOLD], '2026-11-10T00:00:00Z')] })
    expect(onlyHeld).toMatchObject({ action: 'none', closeIssues: [], heldIssue: 9 })
  })
  it('a hold label removed → the next decision moves the groups again', () => {
    const issues = [issue(12, LABEL_WARNING, '2026-11-10T00:00:00Z')]
    expect(decide({ ...base, usageItems: usage(10), runners: ALL_HOSTED, issues }).action).toBe('switch-to-ubicloud')
  })
})

describe('decide — retiring the old switched issues (no move back on the 1st)', () => {
  const DEC = new Date('2026-12-01T03:00:00Z')
  it('transition: open unheld switched issue from Nov, all on Ubicloud, Dec 1 usage $0 → action none, retireIssues [it], credit none', () => {
    const d = decide({ ...base, now: DEC, usageItems: [item('2026-12-01T00:00:00Z', 0)], issues: [issue(2213, LABEL_SWITCHED, '2026-11-16T00:00:00Z')] })
    expect(d).toMatchObject({ action: 'none', groups: [], retireIssues: [2213], unmarkIssues: [] })
    expect(d.credit).toMatchObject({ action: 'none', issue: null, closeIssues: [] })
  })
  it('deploy day: switched issue open, all on Ubicloud, $301 used → retire it, warn-credit, move nothing', () => {
    const d = decide({ ...base, usageItems: usage(301, 12), now: LATE, issues: [issue(2213, LABEL_SWITCHED, '2026-11-16T00:00:00Z')] })
    expect(d).toMatchObject({ action: 'none', groups: [], retireIssues: [2213] })
    expect(d.credit.action).toBe('warn-credit')
  })
  it('a held switched issue is not retired: it is in unmarkIssues and acts as the hold', () => {
    const d = decide({ ...base, usageItems: usage(10), runners: ALL_HOSTED, issues: [issueWith(2213, [LABEL_SWITCHED, LABEL_HOLD], '2026-11-16T00:00:00Z')] })
    expect(d).toMatchObject({ action: 'none', holdBlocking: true, heldIssue: 2213, retireIssues: [], unmarkIssues: [2213] })
  })
  it('a CLOSED switched issue is never consulted', () => {
    const d = decide({ ...base, usageItems: usage(10), issues: [issue(5, LABEL_SWITCHED, '2026-11-20T00:00:00Z', 'closed')] })
    expect(d).toMatchObject({ retireIssues: [], unmarkIssues: [] })
  })
  it('retiring is independent of the runner decision (drift and an unreachable app still retire)', () => {
    const drift = decide({ ...base, usageItems: usage(10), runners: { ...ALL_UBI, CHECKS: null }, issues: [issue(5, LABEL_SWITCHED, '2026-11-16T00:00:00Z')] })
    expect(drift).toMatchObject({ action: 'switch-to-ubicloud', retireIssues: [5] })
    const down = decide({ ...base, usageItems: usage(10), ubicloudConnected: false, issues: [issue(5, LABEL_SWITCHED, '2026-11-16T00:00:00Z')] })
    expect(down).toMatchObject({ action: 'ubicloud-unreachable', retireIssues: [5] })
  })
})

describe('creditLow', () => {
  it('$249.99 not projected → none; $250 → warn-credit', () => {
    const at = (usd: number) => decide({ ...base, now: LATE, usageItems: usage(usd, 12) })
    expect(summarizeUsage(usage(249.99, 12), LATE).projectedExhaustion).toBeNull() // the premise: not projected
    expect(at(249.99).credit.action).toBe('none')
    expect(at(250).credit.action).toBe('warn-credit')
  })
  it('$100 + projected this month → warn-credit; $99.99 projected → none', () => {
    expect(decide({ ...base, usageItems: usage(100) }).credit.action).toBe('warn-credit') // $100 in one day: gone in 2 days
    expect(decide({ ...base, usageItems: usage(99.99) }).credit.action).toBe('none')
  })
  it('$100 that lasts the month is not projected → none', () => {
    expect(creditLow(summarizeUsage(usage(100, 12), LATE))).toBe(false)
  })
  it('open credit issue from this month → refresh-credit with it', () => {
    const d = decide({ ...base, usageItems: usage(280), issues: [issue(30, LABEL_CREDIT, '2026-11-05T00:00:00Z')] })
    expect(d.credit).toEqual({ action: 'refresh-credit', issue: 30, closeIssues: [] })
  })
  it('credit issue from an earlier month → closed (close-credit when not low, closeIssues with warn-credit when low)', () => {
    const old = issue(30, LABEL_CREDIT, '2026-10-05T00:00:00Z')
    expect(decide({ ...base, usageItems: usage(10), issues: [old] }).credit).toEqual({ action: 'close-credit', issue: null, closeIssues: [30] })
    expect(decide({ ...base, usageItems: usage(280), issues: [old] }).credit).toEqual({ action: 'warn-credit', issue: null, closeIssues: [30] })
  })
  it('held credit issue from an earlier month → never closed, a new warn-credit for this month', () => {
    const old = issueWith(30, [LABEL_CREDIT, LABEL_HOLD], '2026-10-05T00:00:00Z')
    expect(decide({ ...base, usageItems: usage(280), issues: [old] }).credit).toEqual({ action: 'warn-credit', issue: null, closeIssues: [] })
    expect(decide({ ...base, usageItems: usage(10), issues: [old] }).credit).toEqual({ action: 'none', issue: null, closeIssues: [] })
  })
  it('two open unheld credit issues this month → refresh the oldest, close the other as a duplicate; a held one is never closed', () => {
    const issues = [
      issue(32, LABEL_CREDIT, '2026-11-06T00:00:00Z'),
      issue(31, LABEL_CREDIT, '2026-11-06T00:00:00Z'), // same instant: the lower number wins
      issueWith(33, [LABEL_CREDIT, LABEL_HOLD], '2026-11-04T00:00:00Z'),
    ]
    expect(decide({ ...base, usageItems: usage(280), issues }).credit).toEqual({ action: 'refresh-credit', issue: 31, closeIssues: [32] })
  })
  it('only a held credit issue exists this month → refresh that one, never a second', () => {
    const d = decide({ ...base, usageItems: usage(280), issues: [issueWith(33, [LABEL_CREDIT, LABEL_HOLD], '2026-11-04T00:00:00Z')] })
    expect(d.credit).toEqual({ action: 'refresh-credit', issue: 33, closeIssues: [] })
  })
  it('a CLOSED credit issue created this month + still low → credit none, nothing created', () => {
    const d = decide({ ...base, usageItems: usage(280), issues: [issue(30, LABEL_CREDIT, '2026-11-05T00:00:00Z', 'closed')] })
    expect(d.credit).toEqual({ action: 'none', issue: null, closeIssues: [] })
  })
  it('a CLOSED credit issue from an earlier month does not silence this month', () => {
    expect(decide({ ...base, usageItems: usage(280), issues: [issue(30, LABEL_CREDIT, '2026-10-05T00:00:00Z', 'closed')] }).credit.action).toBe('warn-credit')
  })
  it('the credit decision is made under an outage hold and with the app missing (independent of the runner decision)', () => {
    const d = decide({ ...base, usageItems: usage(280), ubicloudConnected: false, runners: ALL_HOSTED, issues: [issueWith(12, [LABEL_HOLD], '2026-11-10T00:00:00Z')] })
    expect(d.action).toBe('none')
    expect(d.credit.action).toBe('warn-credit')
  })
})

describe('texts — credit and runner notices', () => {
  const u = (items: unknown[], now = NOW) => summarizeUsage(items, now)
  it('credit notices: exhausted / projected / threshold-only each get their own wording', () => {
    const spent = creditNotifyText(u(usage(310)), 7)
    expect(spent).toBe('Actions credit spent ($310 of $300) — the always-hosted CI jobs now bill real money ($0.006/min) (issue #7).')
    const projected = creditNotifyText(u(usage(280)), 7)
    expect(projected).toBe('Actions credit: $280 of $300 used, projected to run out 2026-11-12 — after that the always-hosted CI jobs bill real money ($0.006/min) (issue #7).')
    expect(projected).not.toMatch(/spent/)
    const threshold = creditNotifyText(u(usage(260, 12), LATE), 7)
    expect(threshold).toBe('Actions credit: $260 of $300 used — projected to last the month at this pace, but little is left (issue #7).')
    expect(threshold).not.toMatch(/spent|run out/)
    expect(creditNotifyText(u(usage(260, 12), LATE), null)).not.toMatch(/issue #/)
  })
  it('the credit issue title and opening sentence follow the same three states, "spent" only on spent credit', () => {
    const t = (items: unknown[], now = NOW) => creditIssueText(u(items, now), now, CONFIG, [])
    expect(t(usage(310)).title).toBe('Actions credit spent — $310 of $300 used (Nov 2026)')
    expect(t(usage(310)).body).toMatch(/is used up for Nov 2026/)
    expect(t(usage(280)).title).toBe('Actions credit running low — $280 of $300 used (Nov 2026)')
    expect(t(usage(280)).body).toMatch(/runs out 2026-11-12/)
    expect(t(usage(260, 12), LATE).body).toMatch(/at this pace it lasts the month/)
    expect(t(usage(280)).body).not.toMatch(/used up/)
  })
  it('the credit issue body has the documented sections and lists the hosted groups (or "none")', () => {
    const body = creditIssueText(u(usage(312.5)), NOW, CONFIG, ['LIGHT', 'DB']).body
    for (const h of ['## What it means', '## Usage', '## Groups on GitHub-hosted runners now', '## What to check', '## Closes by itself on the 1st']) expect(body).toContain(h)
    expect(body).toContain('- Billed beyond the credit so far: $12.50.')
    expect(body).toContain('LIGHT, DB')
    expect(body).toContain('npm run ci:runner -- status')
    expect(body).toContain('$0.006 a minute')
    expect(creditIssueText(u(usage(280)), NOW, CONFIG, []).body).toMatch(/## Groups on GitHub-hosted runners now\nnone\n/)
  })
  it('runner notices name the groups and the next step', () => {
    expect(notifyText('switch-to-ubicloud', u(usage(10)), 12, ['LIGHT', 'DB'])).toBe('CI runner group(s) LIGHT, DB were on GitHub-hosted runners and are back on Ubicloud (issue #12).')
    expect(notifyText('blocked-not-connected', u(usage(10)), null, ['DB'])).toBe('CI runner group(s) DB are on GitHub-hosted runners and cannot move back to Ubicloud: connect the Ubicloud app to eaglewatch-ph.')
    expect(notifyText('ubicloud-unreachable', u(usage(10)), 5, [])).toMatch(/CI is on Ubicloud.*no longer counts as connected.*Queued.*hold label.*hosted all --requeue/)
    expect(notifyText('close-warning', u(usage(10)), 5, [])).toBe('')
  })
  it('the hold notice names the label and issue, and adds the app warning when it is missing', () => {
    expect(holdNotifyText(u(usage(10)), 40)).toMatch(/ON HOLD \(label ci-allowance:hold on #40\)/)
    expect(holdNotifyText(u(usage(10)), 40)).not.toMatch(/app is also not connected/)
    expect(holdNotifyText(u(usage(10)), 40, true)).toMatch(/Ubicloud app is also not connected/)
  })
  it('the warning and unreachable issues name the groups and carry the "All repositories" advice and the runbook', () => {
    const w = warningIssueText(u(usage(10)), NOW, CONFIG, ['no Ubicloud app installation on eaglewatch-ph'], ['LIGHT'], ['CHECKS'])
    expect(w.title).toBe("Can't move CI to Ubicloud — connect the Ubicloud app to eaglewatch-ph")
    expect(w.body).toMatch(/Runner group\(s\) LIGHT are on GitHub-hosted runners/)
    expect(w.body).toMatch(/Groups still on Ubicloud.*CHECKS/)
    expect(w.body).toMatch(/Choose \*\*All repositories\*\*/)
    const r = unreachableIssueText(u(usage(10)), NOW, CONFIG, [], ['CHECKS', 'DB'])
    expect(r.body).toMatch(/Runner group\(s\) CHECKS, DB are set to Ubicloud/)
    expect(r.body).toContain(LABEL_HOLD)
    expect(r.body).toContain('npm run ci:runner -- hosted all --requeue')
  })
  it('the retire notice names every retired issue; RETIRE_COMMENT is the exact owner-approved copy', () => {
    expect(retireNotifyText([2213])).toBe('CI allowance: old "CI moved to Ubicloud" issue #2213 closed — CI now stays on Ubicloud all month and nothing moves back.')
    expect(retireNotifyText([1, 2])).toMatch(/issues #1, #2 closed/)
    expect(RETIRE_COMMENT).toBe('CI now stays on Ubicloud all month, so the Actions credit pays for the jobs that must run on GitHub-hosted runners. Nothing moves back on the 1st and this issue is no longer used (see .github/workflows/README.md, "Runners"). Closing.')
  })
  it('no issue text or notice mentions "back on the 1st" or "$270" (the credit issue alone says it closes on the 1st)', () => {
    const us = [u(usage(310)), u(usage(280)), u(usage(260, 12), LATE)]
    const all: string[] = []
    for (const x of us) {
      for (const t of [warningIssueText(x, NOW, CONFIG, ['n'], ['LIGHT'], ['DB']), unreachableIssueText(x, NOW, CONFIG, ['n'], ['DB']), creditIssueText(x, NOW, CONFIG, ['LIGHT'])]) all.push(t.title, t.body)
      all.push(creditNotifyText(x, 7), holdNotifyText(x, 7, true), retireNotifyText([1]))
      for (const a of ['switch-to-ubicloud', 'blocked-not-connected', 'ubicloud-unreachable', 'close-warning']) all.push(notifyText(a, x, 7, ['LIGHT']))
    }
    for (const t of all) expect(t).not.toMatch(/back on the 1st|\$270|switch-back|the switch is due/)
    const noFirst = [...all.filter((t) => !t.includes('## Closes by itself on the 1st'))]
    for (const t of noFirst) expect(t).not.toMatch(/the 1st/)
    expect(Object.values(CONFIG).join(' ')).not.toMatch(/270/)
  })
})

// ---- two runners: the Mac check (main) and the GitHub backup (--standby) ---------------------

describe('standbyState', () => {
  const at = (minAgo: number) => new Date(NOW.getTime() - minAgo * 60_000).toISOString()
  const st = (value: unknown, minutes = 200) => standbyState({ value, now: NOW, minutes })
  it('exports the documented names and numbers', () => {
    expect(HEARTBEAT_VARIABLE).toBe('CI_ALLOWANCE_LAST_CHECK')
    expect(BACKUP_STANDBY_MINUTES).toBe(200)
  })
  it('fresh only when under the limit: 199 min yes, exactly 200 no, 201 no', () => {
    expect(st(at(199)).fresh).toBe(true)
    expect(st(at(200)).fresh).toBe(false)
    expect(st(at(201)).fresh).toBe(false)
    expect(st(at(199))).toMatchObject({ heartbeatAt: at(199), ageMin: 199, thresholdMin: 200 })
  })
  it('a heartbeat a few minutes in the future is clock skew (fresh); more than 5 minutes is not', () => {
    expect(st(at(-4)).fresh).toBe(true)
    expect(st(at(-5)).fresh).toBe(true)
    const far = st(at(-6))
    expect(far.fresh).toBe(false)
    expect(far.reason).toMatch(/future/)
  })
  it.each([[undefined], [null], [''], ['   '], ['not a date'], [12345 as unknown]])('%j is not fresh and says why', (v) => {
    const s = st(v)
    expect(s).toMatchObject({ fresh: false, thresholdMin: 200 })
    expect(s.reason.length).toBeGreaterThan(5)
  })
  it('the reason tells missing from unreadable', () => {
    expect(st(undefined).reason).toMatch(/no heartbeat/)
    expect(st('garbage').reason).toMatch(/not a readable date/)
    expect(st(at(500)).reason).toMatch(/over 200/)
  })
})

// ---- CLI level, fake gh ----------------------------------------------------------------

type Res = { ok: boolean; code: number; out: string; err?: string }
const ok = (out = ''): Res => ({ ok: true, code: 0, out })
const bad = (err: string): Res => ({ ok: false, code: 1, out: '', err })

class FakeGh {
  vars = new Map<string, string>()
  /** the repo variable CI_ALLOWANCE_LAST_CHECK (the main runner's heartbeat), kept apart from the runner variables; null = unset */
  heartbeat: string | null = null
  usageItems: unknown[] = usage(280)
  installations: Record<string, unknown>[] = [{ id: 11, app_slug: 'ubicloud-runners', repository_selection: 'all', suspended_at: null }]
  /** repositories a 'selected' installation can see; null = the token may not read them (403) */
  installRepos: string[] | null = null
  issues: { number: number; title: string; createdAt: string; labels: { name: string }[]; state: string; body?: string }[] = []
  /** "org/repo" -> visibility answered by `gh api repos/<org>/<repo>`; a repo that is not listed answers HTTP 404 */
  visibility: Record<string, string> = {}
  failOn: RegExp | null = null
  failSet: string | null = null
  calls: string[][] = []
  nextIssue = 100
  /** the run's clock: created issues are stamped with it (set by run()) */
  now = NOW
  gh = (args: string[]): Res => {
    this.calls.push(args)
    const a = args.join(' ')
    if (this.failOn?.test(a)) return bad('HTTP 500')
    if (args[0] === 'api' && args[1].startsWith('repos/')) { const v = this.visibility[args[1].slice(6)]; return v ? ok(v + '\n') : bad('HTTP 404') }
    if (a.startsWith('api /enterprises/')) return ok(JSON.stringify({ usageItems: this.usageItems }))
    if (a.startsWith('api /user/installations/')) return this.installRepos ? ok(JSON.stringify({ total_count: this.installRepos.length, repositories: this.installRepos.map((full_name) => ({ full_name })) })) : bad('HTTP 403')
    if (a.startsWith('api /orgs/')) return ok(JSON.stringify({ total_count: this.installations.length, installations: this.installations }))
    if (args[0] === 'variable' && args[1] === 'list') return ok(JSON.stringify([...this.vars].map(([name, value]) => ({ name, value }))))
    if (args[0] === 'variable' && args[1] === 'get') {
      if (args[2] !== HEARTBEAT_VARIABLE) return bad(`variable ${args[2]} was not found`)
      return this.heartbeat === null ? bad('HTTP 404: Not Found') : ok(JSON.stringify({ value: this.heartbeat }))
    }
    if (args[0] === 'variable' && args[1] === 'set') {
      if (this.failSet === args[2]) return bad('HTTP 403')
      if (args[2] === HEARTBEAT_VARIABLE) { this.heartbeat = args[args.indexOf('--body') + 1]; return ok() }
      this.vars.set(args[2], args[args.indexOf('--body') + 1]); return ok()
    }
    if (args[0] === 'variable' && args[1] === 'delete') return this.vars.delete(args[2]) ? ok() : bad(`variable ${args[2]} was not found`)
    if (args[0] === 'issue' && args[1] === 'list') {
      const label = args[args.indexOf('--label') + 1]
      const state = args[args.indexOf('--state') + 1]
      // like gh: `--state all` lists closed issues too, and every issue carries its state in capitals
      return ok(JSON.stringify(this.issues.filter((i) => (state === 'all' || i.state === state) && i.labels.some((l) => l.name === label)).map((i) => ({ ...i, state: i.state.toUpperCase() }))))
    }
    if (args[0] === 'label' && args[1] === 'create') return ok()
    if (args[0] === 'issue' && args[1] === 'create') {
      const n = this.nextIssue++
      this.issues.push({ number: n, title: args[args.indexOf('--title') + 1], body: args[args.indexOf('--body') + 1], createdAt: this.now.toISOString(), labels: [{ name: args[args.indexOf('--label') + 1] }], state: 'open' })
      return ok(`https://github.com/eaglewatch-ph/eaglewatch/issues/${n}\n`)
    }
    if (args[0] === 'issue' && args[1] === 'edit') {
      const i = this.issues.find((x) => x.number === +args[2])
      if (i && args.includes('--body')) { i.body = args[args.indexOf('--body') + 1]; i.title = args[args.indexOf('--title') + 1] }
      if (i && args.includes('--remove-label')) i.labels = i.labels.filter((l) => l.name !== args[args.indexOf('--remove-label') + 1])
      return ok()
    }
    if (args[0] === 'issue' && args[1] === 'comment') return ok()
    if (args[0] === 'issue' && args[1] === 'close') { this.issues.find((i) => i.number === +args[2])!.state = 'closed'; return ok() }
    return bad(`unexpected gh ${a}`)
  }
  async run(argv: string[], now = NOW) {
    this.now = now
    const lines: string[] = []
    const { code, result } = await runCiAllowance({ argv, gh: this.gh, now, sleep: async () => {}, out: (s: string) => lines.push(s), err: () => {} })
    return { code, result: result as Record<string, any>, lines }
  }
  /** the heartbeat write(s): the one extra write every ok --apply run of the main runner makes, last */
  heartbeatWrites() {
    return this.calls.filter((c) => c[0] === 'variable' && c[1] === 'set' && c[2] === HEARTBEAT_VARIABLE)
  }
  /** every write: variable / issue / run / label calls (a failed lookup must write nothing, labels included).
   *  Reads (variable list/get) and the heartbeat write are not counted: see heartbeatWrites() and the two-runners tests. */
  mutating() {
    return this.calls.filter((c) => (c[0] === 'variable' && c[1] !== 'list' && c[1] !== 'get' && c[2] !== HEARTBEAT_VARIABLE) || (c[0] === 'issue' && c[1] !== 'list') || (c[0] === 'run' && c[1] !== 'list') || c[0] === 'label')
  }
  /** writes other than the idempotent label ensure that every healthy --apply run makes */
  mutatingNoLabels() {
    return this.mutating().filter((c) => c[0] !== 'label')
  }
  /** the writes to the four runner variables only (the heartbeat variable is separate) */
  runnerWrites(from = 0) {
    return this.calls.slice(from).filter((c) => c[0] === 'variable' && ['set', 'delete'].includes(c[1]) && /^CI_RUNNER_/.test(c[2] ?? ''))
  }
  setAll(label = UC) { for (const v of ['CHECKS', 'LIGHT', 'DB', 'BROWSER']) this.vars.set(`CI_RUNNER_${v}`, label); return this }
}

describe('ci:allowance labels', () => {
  it('every label fits GitHub limits: description <= 100 chars, name <= 50; switched is no longer created, credit is', () => {
    expect(LABELS.map((l) => l.name)).toEqual([LABEL_WARNING, LABEL_HOLD, LABEL_CREDIT])
    for (const l of LABELS) {
      expect(l.description.length, l.name).toBeLessThanOrEqual(100)
      expect(l.name.length, l.name).toBeLessThanOrEqual(50)
    }
    expect(LABELS.find((l) => l.name === LABEL_CREDIT)).toMatchObject({ color: '5319E7', description: 'ci:allowance: the Actions credit runs out this month; always-hosted jobs then bill cash' })
  })
})

describe('ci:allowance labels on --apply', () => {
  const labelCreates = (g: FakeGh) => g.calls.filter((c) => c[0] === 'label' && c[1] === 'create').map((c) => c[2])
  it('--apply ensures every label on every run, even when nothing is decided (hold label exists before it is needed)', async () => {
    const g = new FakeGh().setAll(); g.usageItems = usage(10)
    expect((await g.run(['--apply', '--json'])).result.action).toBe('none')
    expect(labelCreates(g)).toEqual(LABELS.map((l) => l.name))
    await g.run(['--apply', '--json'])
    expect(labelCreates(g)).toHaveLength(LABELS.length * 2)
  })
  it('a dry run creates no labels', async () => {
    const g = new FakeGh(); g.usageItems = usage(10)
    await g.run(['--json'])
    expect(labelCreates(g)).toEqual([])
  })
  it('a label failure does not abort the run: the move still happens and the failure is reported', async () => {
    const g = new FakeGh()
    g.failOn = /^label create ci-allowance:hold/
    const { code, result } = await g.run(['--apply', '--json'])
    expect(code).toBe(0)
    expect(result).toMatchObject({ ok: true, action: 'switch-to-ubicloud', applied: true })
    expect(result.notify).toMatch(/could not create label\(s\) ci-allowance:hold/)
    expect(g.vars.size).toBe(4)
  })
})

describe('ci:allowance public repos', () => {
  const mixed = () => [
    item('2026-11-01T00:00:00Z', 280, { discountAmount: 280, netAmount: 0 }),
    pub('2026-11-02T00:00:00Z', 84.85),
  ]
  it('a repo GitHub says is public is left out of the used credit', async () => {
    const g = new FakeGh(); g.usageItems = mixed(); g.visibility = { 'claude-pipeline/claude-pipeline': 'public', 'eaglewatch-ph/eaglewatch': 'private' }
    const { result } = await g.run(['--json'])
    expect(result).toMatchObject({ ok: true, usedUsd: 280, cashUsd: 0, excludedUsd: 84.85, excludedRepos: ['claude-pipeline/claude-pipeline'], unknownRepos: [] })
  })
  it('the plain CLI line does not say "not this month" next to billed cash with counted usage under the credit', async () => {
    const g = new FakeGh(); g.usageItems = [item('2026-11-01T00:00:00Z', 310, { organizationName: 'claude-pipeline', repositoryName: 'claude-pipeline', discountAmount: 300, netAmount: 10 })]
    g.visibility = { 'claude-pipeline/claude-pipeline': 'public', 'eaglewatch-ph/eaglewatch': 'private' }
    const { lines } = await g.run([])
    const used = lines.find((l) => l.startsWith('used:')) ?? ''
    expect(used).toMatch(/already billed beyond the credit/)
    expect(used).not.toMatch(/not this month/)
  })
  it('a failed visibility lookup keeps that repo counted and does not fail the run', async () => {
    const g = new FakeGh(); g.usageItems = mixed(); g.visibility = { 'eaglewatch-ph/eaglewatch': 'private' } // claude-pipeline answers 404
    const { code, result } = await g.run(['--json'])
    expect(code).toBe(0)
    expect(result).toMatchObject({ ok: true, usedUsd: 364.85, excludedRepos: [], unknownRepos: ['claude-pipeline/claude-pipeline'] })
  })
})

describe('ci:allowance CLI', () => {
  it('dry run (default) decides but changes nothing', async () => {
    const g = new FakeGh()
    const { code, result } = await g.run(['--json'])
    expect(code).toBe(0)
    expect(result).toMatchObject({ ok: true, action: 'switch-to-ubicloud', applied: false, usedUsd: 280, ubicloudConnected: true, notify: '', creditAction: 'warn-credit', retired: [] })
    expect(g.mutating()).toEqual([])
  })
  it('--json prints exactly one JSON object with the documented fields', async () => {
    const g = new FakeGh()
    const { lines } = await g.run(['--json'])
    expect(lines).toHaveLength(1)
    expect(Object.keys(JSON.parse(lines[0])).sort()).toEqual(
      ['action', 'applied', 'cashUsd', 'creditAction', 'creditIssue', 'excludedRepos', 'excludedUsd', 'heartbeat', 'held', 'hoursToExhaustion', 'includedUsd', 'issue', 'notify', 'ok', 'pct', 'perDayUsd', 'phase', 'projectedExhaustion', 'retired', 'runners', 'standby', 'ubicloudConnected', 'ubicloudNotes', 'unknownRepos', 'unmarked', 'usedUsd'])
  })
  it('human output (no --json) explains a dry run and prints the credit line', async () => {
    const { lines } = await new FakeGh().run([])
    expect(lines.join('\n')).toMatch(/dry run/)
    expect(lines).toContain('credit: warn-credit')
  })
  it('--apply moves every group found hosted, opens ONE credit issue (no tracking issue), and notifies', async () => {
    const g = new FakeGh()
    const { code, result } = await g.run(['--apply', '--json'])
    expect(code).toBe(0)
    expect(result.applied).toBe(true)
    expect([...g.vars.keys()].sort()).toEqual(['CI_RUNNER_BROWSER', 'CI_RUNNER_CHECKS', 'CI_RUNNER_DB', 'CI_RUNNER_LIGHT'])
    expect([...g.vars.values()].every((v) => v === UC)).toBe(true)
    expect(g.issues).toHaveLength(1)
    expect(g.issues[0].labels[0].name).toBe(LABEL_CREDIT)
    expect(g.issues[0].title).toBe('Actions credit running low — $280 of $300 used (Nov 2026)')
    expect(result).toMatchObject({ action: 'switch-to-ubicloud', issue: null, creditAction: 'warn-credit', creditIssue: 100 })
    expect(result.notify).toMatch(/CI runner group\(s\) CHECKS, LIGHT, DB, BROWSER were on GitHub-hosted runners and are back on Ubicloud\./)
    expect(result.notify).toMatch(/Actions credit: \$280 of \$300 used, projected to run out/)
    expect(g.calls.every((c) => c[0] === 'api' || c.includes('--repo'))).toBe(true)
    // the credit issue is written after the move: it must not list the groups as hosted now
    expect(g.issues[0].body).toMatch(/## Groups on GitHub-hosted runners now\nnone\n/)
  })
  it('no gh api user call is made (the author trust is gone; it was only a failure point)', async () => {
    const g = new FakeGh()
    await g.run(['--apply', '--json'])
    expect(g.calls.some((c) => c[0] === 'api' && c[1] === 'user')).toBe(false)
  })
  it('runner status is read before any issue list', async () => {
    const g = new FakeGh()
    await g.run(['--json'])
    const firstStatus = g.calls.findIndex((c) => c[0] === 'variable' && c[1] === 'list')
    const firstIssues = g.calls.findIndex((c) => c[0] === 'issue' && c[1] === 'list')
    expect(firstStatus).toBeGreaterThanOrEqual(0)
    expect(firstStatus).toBeLessThan(firstIssues)
  })
  it('drift end to end: CHECKS unset, the rest on Ubicloud → exactly one variable set, no issue created, the notice names CHECKS', async () => {
    const g = new FakeGh().setAll(); g.vars.delete('CI_RUNNER_CHECKS'); g.usageItems = usage(10)
    const { code, result } = await g.run(['--apply', '--json'])
    expect(code).toBe(0)
    expect(g.runnerWrites().map((c) => c.slice(0, 5))).toEqual([['variable', 'set', 'CI_RUNNER_CHECKS', '--body', UC]])
    expect(g.calls.filter((c) => c[0] === 'issue' && c[1] === 'create')).toEqual([])
    expect(result).toMatchObject({ action: 'switch-to-ubicloud', creditAction: 'none' })
    expect(result.notify).toBe('CI runner group(s) CHECKS were on GitHub-hosted runners and are back on Ubicloud.')
  })
  it('partial-hosted: only hosted groups are set, the rest keep their label', async () => {
    const g = new FakeGh(); g.vars.set('CI_RUNNER_CHECKS', 'ubicloud-standard-4-ubuntu-2404')
    await g.run(['--apply', '--json'])
    expect(g.vars.get('CI_RUNNER_CHECKS')).toBe('ubicloud-standard-4-ubuntu-2404')
    expect(g.vars.get('CI_RUNNER_LIGHT')).toBe(UC)
    expect(g.vars.size).toBe(4)
  })
  it.each([
    ['suspended', [{ id: 11, app_slug: 'ubicloud-runners', repository_selection: 'all', suspended_at: '2026-11-01T00:00:00Z' }], null],
    ['selected repos without eaglewatch', [{ id: 11, app_slug: 'ubicloud-runners', repository_selection: 'selected', suspended_at: null }], ['eaglewatch-ph/other']],
    ['selected repos that cannot be read', [{ id: 11, app_slug: 'ubicloud-runners', repository_selection: 'selected', suspended_at: null }], null],
    ['no repository_selection', [{ id: 11, app_slug: 'ubicloud-runners', suspended_at: null }], null],
  ])('a Ubicloud installation that is %s is NOT connected: warns, sets nothing', async (_n, installations, repos) => {
    const g = new FakeGh(); g.installations = installations as Record<string, unknown>[]; g.installRepos = repos as string[] | null
    const { result, lines } = await g.run(['--apply', '--json'])
    expect(result).toMatchObject({ action: 'blocked-not-connected', ubicloudConnected: false })
    expect(g.vars.size).toBe(0)
    expect(lines).toHaveLength(1)
  })
  it('ubicloudNotes (the reasons) are in the JSON and in the warning issue body, which says to choose All repositories', async () => {
    const g = new FakeGh(); g.installations = [{ id: 11, app_slug: 'ubicloud-runners', repository_selection: 'selected', suspended_at: null }]; g.installRepos = null
    const { result } = await g.run(['--apply', '--json'])
    expect(result.ubicloudNotes).toHaveLength(1)
    expect(result.ubicloudNotes[0]).toMatch(/limited to selected repositories/)
    const body = g.issues.find((i) => i.labels[0].name === LABEL_WARNING)!.body as string
    expect(body).toMatch(/Choose \*\*All repositories\*\*/)
    expect(body).not.toMatch(/or select that repository/)
    expect(body).toContain(result.ubicloudNotes[0])
  })
  it('ubicloudNotes is empty when the app is connected', async () => {
    expect((await new FakeGh().run(['--json'])).result.ubicloudNotes).toEqual([])
  })
  it('a "selected" installation that lists eaglewatch-ph/eaglewatch is connected', async () => {
    const g = new FakeGh(); g.installations = [{ id: 11, app_slug: 'ubicloud-runners', repository_selection: 'selected', suspended_at: null }]
    g.installRepos = ['eaglewatch-ph/other', 'eaglewatch-ph/eaglewatch']
    const { result } = await g.run(['--apply', '--json'])
    expect(result).toMatchObject({ action: 'switch-to-ubicloud', ubicloudConnected: true })
    expect(g.vars.size).toBe(4)
  })
  it('reads installations beyond the first page (per_page=100, then page 2)', async () => {
    const g = new FakeGh()
    const filler = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, app_slug: `app-${i}`, repository_selection: 'all', suspended_at: null }))
    const orig = g.gh
    g.gh = (args: string[]) => {
      const a = args.join(' ')
      if (a.startsWith('api /orgs/')) g.calls.push(args)
      if (a.startsWith('api /orgs/') && a.includes('&page=1')) return ok(JSON.stringify({ total_count: 101, installations: filler }))
      if (a.startsWith('api /orgs/') && a.includes('&page=2')) return ok(JSON.stringify({ total_count: 101, installations: [{ id: 500, app_slug: 'ubicloud-runners', repository_selection: 'all', suspended_at: null }] }))
      return orig(args)
    }
    const { result } = await g.run(['--json'])
    expect(result.ubicloudConnected).toBe(true)
    expect(g.calls.some((c) => c[1]?.includes('per_page=100'))).toBe(true)
  })
  it('app missing with groups hosted: --apply opens the warning issue (and the credit one) and sets NOTHING', async () => {
    const g = new FakeGh(); g.installations = [{ app_slug: 'some-other-app' }]
    const { code, result } = await g.run(['--apply', '--json'])
    expect(code).toBe(0)
    expect(result).toMatchObject({ action: 'blocked-not-connected', applied: true, ubicloudConnected: false })
    expect(result.notify).toMatch(/cannot move back to Ubicloud: connect the Ubicloud app/)
    expect(g.vars.size).toBe(0)
    const warn = g.issues.find((i) => i.labels[0].name === LABEL_WARNING)!
    expect(warn.title).toBe("Can't move CI to Ubicloud — connect the Ubicloud app to eaglewatch-ph")
  })
  it('an open warning is refreshed (edited), not duplicated', async () => {
    const g = new FakeGh(); g.installations = []
    g.issues.push({ number: 7, title: 'w', createdAt: '2026-11-10T00:00:00Z', labels: [{ name: LABEL_WARNING }], state: 'open' })
    const { result } = await g.run(['--apply', '--json'])
    expect(result.issue).toBe(7)
    expect(g.calls.filter((c) => c[0] === 'issue' && c[1] === 'create').map((c) => c[c.indexOf('--label') + 1])).toEqual([LABEL_CREDIT]) // no second WARNING issue
    expect(g.calls.some((c) => c[0] === 'issue' && c[1] === 'edit' && c[2] === '7')).toBe(true)
  })
  it.each([
    ['billing', /api \/enterprises\//],
    ['installations', /api \/orgs\//],
    ['variables', /variable list/],
    ['issues', /issue list/],
  ])('a failed %s lookup is non-destructive: exit 1, nothing changed, notify explains', async (_n, re) => {
    const g = new FakeGh(); g.failOn = re
    const { code, result } = await g.run(['--apply', '--json'])
    expect(code).toBe(1)
    expect(result).toMatchObject({ ok: false, applied: false, action: 'none', phase: 'lookup' })
    expect(result.notify).toMatch(/nothing was changed/)
    expect(g.mutating()).toEqual([])
  })
  it('a failed credit-issue lookup (the label list) is a failed lookup too: nothing written', async () => {
    const g = new FakeGh(); g.failOn = /^issue list --label ci-allowance:credit/
    const { code, result } = await g.run(['--apply', '--json'])
    expect(code).toBe(1)
    expect(result.notify).toMatch(/nothing was changed: issue list \(ci-allowance:credit\)/)
    expect(g.mutating()).toEqual([])
  })
  it('a failed lookup writes no labels and its notice never mentions labels, even when label creation would fail', async () => {
    const g = new FakeGh(); g.failOn = /api \/enterprises\/|label create/
    const { code, result } = await g.run(['--apply', '--json'])
    expect(code).toBe(1)
    expect(result.notify).toMatch(/nothing was changed: billing usage/)
    expect(result.notify).not.toMatch(/label/i)
    expect(g.calls.some((c) => c[0] === 'label')).toBe(false)
  })
  it('a billing response without usageItems is a failed lookup, not zero usage', async () => {
    const g = new FakeGh(); g.usageItems = undefined as unknown as unknown[]
    const { code } = await g.run(['--apply', '--json'])
    expect(code).toBe(1)
    expect(g.mutating()).toEqual([])
  })
  it('rejects unknown flags with exit 2', async () => {
    const g = new FakeGh()
    expect((await g.run(['--force'])).code).toBe(2)
    expect(g.calls).toEqual([])
  })
})

describe('ci:allowance CLI — deploy day and the month change', () => {
  const oldSwitched = (labels = [LABEL_SWITCHED]) => ({ number: 2213, title: 'CI moved to Ubicloud — $280 of $300 used (Nov 2026)', createdAt: '2026-11-05T00:00:00Z', labels: labels.map((name) => ({ name })), state: 'open', body: '<!-- old record -->' })
  const commentOn = (g: FakeGh, n: number) => g.calls.filter((c) => c[0] === 'issue' && c[1] === 'comment' && c[2] === String(n)).map((c) => c[c.indexOf('--body') + 1])

  it('deploy day end to end: #2213 retired with the comment, ONE credit issue opened, no runner variable touched, heartbeat written', async () => {
    const g = new FakeGh().setAll(); g.usageItems = usage(301)
    g.issues.push(oldSwitched())
    const { code, result } = await g.run(['--apply', '--json'])
    expect(code).toBe(0)
    expect(result).toMatchObject({ ok: true, action: 'none', applied: true, retired: [2213], unmarked: [], creditAction: 'warn-credit', creditIssue: 100, phase: null })
    expect(commentOn(g, 2213)).toEqual([RETIRE_COMMENT])
    expect(g.issues.find((i) => i.number === 2213)!.state).toBe('closed')
    expect(g.issues.filter((i) => i.labels[0].name === LABEL_CREDIT && i.state === 'open')).toHaveLength(1)
    expect(g.issues.find((i) => i.number === 100)!.title).toBe('Actions credit spent — $301 of $300 used (Nov 2026)')
    expect(g.runnerWrites()).toEqual([])
    expect(g.heartbeatWrites()).toHaveLength(1)
    expect(result.notify).toMatch(/Actions credit spent.*old "CI moved to Ubicloud" issue #2213 closed/)
    // the next run does nothing more to #2213 and refreshes (never duplicates) the credit issue
    const mark = g.calls.length
    const again = await g.run(['--apply', '--json'])
    expect(again.result).toMatchObject({ retired: [], creditAction: 'refresh-credit', creditIssue: 100, notify: '' })
    expect(g.calls.slice(mark).filter((c) => c[0] === 'issue' && ['create', 'comment', 'close'].includes(c[1]))).toEqual([])
  })

  it('November to December end to end: the credit issue opens in Nov and is closed by the new-month comment; no runner variable is touched either run', async () => {
    const g = new FakeGh().setAll()
    g.usageItems = usage(301, 12)
    const nov = new Date('2026-11-20T09:00:00Z')
    const first = await g.run(['--apply', '--json'], nov)
    expect(first.result).toMatchObject({ creditAction: 'warn-credit', creditIssue: 100 })
    expect(g.issues[0].createdAt).toBe(nov.toISOString())

    const dec = new Date('2026-12-01T01:00:00Z')
    g.usageItems = [item('2026-12-01T00:00:00Z', 0.4, { discountAmount: 0.4, netAmount: 0 })]
    const mark = g.calls.length
    const second = await g.run(['--apply', '--json'], dec)
    expect(second.code).toBe(0)
    expect(second.result).toMatchObject({ action: 'none', creditAction: 'close-credit', applied: true })
    expect(commentOn(g, 100)).toEqual(['New month: the Actions credit has reset. Closing.'])
    expect(g.issues[0].state).toBe('closed')
    expect(g.runnerWrites()).toEqual([]) // whole test: nothing ever set or deleted a CI_RUNNER_* variable
    expect(g.heartbeatWrites().map((c) => c[4])).toEqual([nov.toISOString(), dec.toISOString()])
    expect(g.calls.slice(mark).filter((c) => c[0] === 'variable' && c[1] !== 'list' && c[1] !== 'get' && c[2] !== HEARTBEAT_VARIABLE)).toEqual([])
  })

  it('a held switched issue end to end: commented, its switched label removed, never closed, still the hold; a second run unmarks nothing', async () => {
    const g = new FakeGh().setAll(); g.usageItems = usage(10)
    g.issues.push(oldSwitched([LABEL_SWITCHED, LABEL_HOLD]))
    const { code, result } = await g.run(['--apply', '--json'])
    expect(code).toBe(0)
    expect(result).toMatchObject({ retired: [], unmarked: [2213] })
    expect(result.held).toMatch(/issue #2213 carries the ci-allowance:hold label/)
    expect(commentOn(g, 2213)).toEqual([RETIRE_COMMENT_HELD])
    expect(RETIRE_COMMENT_HELD).toMatch(/Kept open: it carries the ci-allowance:hold label/)
    expect(g.calls.some((c) => c[0] === 'issue' && c[1] === 'edit' && c.includes('--remove-label') && c.includes(LABEL_SWITCHED))).toBe(true)
    expect(g.calls.some((c) => c[0] === 'issue' && c[1] === 'close')).toBe(false)
    expect(g.issues[0]).toMatchObject({ state: 'open', labels: [{ name: LABEL_HOLD }] })
    expect((await g.run(['--apply', '--json'])).result).toMatchObject({ unmarked: [], retired: [] })
  })

  it('a hold label seen only by the later HOLD listing is kept: the issue is unmarked, never closed', async () => {
    const g = new FakeGh().setAll(); g.usageItems = usage(10)
    g.issues.push(oldSwitched([LABEL_SWITCHED, LABEL_HOLD]))
    const list = g.gh
    // the owner adds the hold between the listings: the switched listing still shows the issue without it
    g.gh = (args: string[]) => {
      const r = list(args)
      if (args[0] === 'issue' && args[1] === 'list' && args[args.indexOf('--label') + 1] === LABEL_SWITCHED) {
        return ok(JSON.stringify(JSON.parse(r.out).map((i: any) => ({ ...i, labels: i.labels.filter((l: any) => l.name !== LABEL_HOLD) }))))
      }
      return r
    }
    const { code, result } = await g.run(['--apply', '--json'])
    expect(code).toBe(0)
    expect(result).toMatchObject({ retired: [], unmarked: [2213] })
    expect(g.calls.some((c) => c[0] === 'issue' && c[1] === 'close')).toBe(false)
    expect(g.issues[0]).toMatchObject({ state: 'open', labels: [{ name: LABEL_HOLD }] })
  })
})

describe('ci:allowance CLI — partial apply and independent steps', () => {
  it('partial apply: the credit issue create fails after the runner move → exit 1, phase apply, variables stay written; the next run creates the issue and sets no variable again', async () => {
    const g = new FakeGh().setAll(); g.vars.delete('CI_RUNNER_CHECKS'); g.usageItems = usage(301)
    g.failOn = /^issue create/
    const first = await g.run(['--apply', '--json'])
    expect(first.code).toBe(1)
    expect(first.result).toMatchObject({ ok: false, applied: false, phase: 'apply' })
    expect(first.result.notify).toMatch(/failed step\(s\): credit action warn-credit/)
    expect(g.vars.get('CI_RUNNER_CHECKS')).toBe(UC)
    expect(g.heartbeatWrites()).toEqual([])
    g.failOn = null
    const mark = g.calls.length
    const second = await g.run(['--apply', '--json'])
    expect(second.code).toBe(0)
    expect(second.result).toMatchObject({ action: 'none', creditAction: 'warn-credit', creditIssue: 100 })
    expect(g.runnerWrites(mark)).toEqual([])
    expect(g.issues).toHaveLength(1)
  })
  it('credit label creation fails: retirement and the runner move are done, exit 1, the notice names the credit step and the label', async () => {
    const g = new FakeGh(); g.usageItems = usage(301)
    g.issues.push({ number: 2213, title: 's', createdAt: '2026-11-05T00:00:00Z', labels: [{ name: LABEL_SWITCHED }], state: 'open' })
    g.failOn = /^label create ci-allowance:credit|^issue create/
    const { code, result } = await g.run(['--apply', '--json'])
    expect(code).toBe(1)
    expect(result).toMatchObject({ ok: false, phase: 'apply', retired: [2213] })
    expect(g.issues[0].state).toBe('closed')
    expect(g.vars.size).toBe(4)
    expect(result.notify).toMatch(/failed step\(s\): credit action warn-credit/)
    expect(result.notify).toMatch(/could not create label\(s\) ci-allowance:credit/)
    expect(g.heartbeatWrites()).toEqual([])
  })
  it('a runner step that fails every run does not starve the credit issue: it is created, exit 1, the notice names the runner step, no heartbeat', async () => {
    const g = new FakeGh(); g.failSet = 'CI_RUNNER_DB'
    const first = await g.run(['--apply', '--json'])
    expect(first.code).toBe(1)
    expect(first.result).toMatchObject({ ok: false, phase: 'apply', creditIssue: 100 })
    expect(first.result.notify).toMatch(/failed step\(s\): runner action switch-to-ubicloud/)
    expect(first.result.notify).not.toMatch(/credit action/)
    expect(g.issues).toHaveLength(1)
    expect(g.heartbeatWrites()).toEqual([])
    const second = await g.run(['--apply', '--json']) // still failing: the credit issue is refreshed, not duplicated
    expect(second.code).toBe(1)
    expect(second.result.creditAction).toBe('refresh-credit')
    expect(g.issues).toHaveLength(1)
  })
  it('a failing retire does not block drift repair or the credit step; the notice names it', async () => {
    const g = new FakeGh(); g.usageItems = usage(301)
    g.issues.push({ number: 2213, title: 's', createdAt: '2026-11-05T00:00:00Z', labels: [{ name: LABEL_SWITCHED }], state: 'open' })
    g.failOn = /^issue close 2213/
    const { code, result } = await g.run(['--apply', '--json'])
    expect(code).toBe(1)
    expect(result.notify).toMatch(/failed step\(s\): retire old issues/)
    expect(g.vars.size).toBe(4)
    expect(g.issues.filter((i) => i.labels[0].name === LABEL_CREDIT)).toHaveLength(1)
  })
  it('refresh-credit edits, never creates a second issue; close-credit comments then closes', async () => {
    const g = new FakeGh().setAll()
    g.issues.push({ number: 30, title: 'old', createdAt: '2026-11-05T00:00:00Z', labels: [{ name: LABEL_CREDIT }], state: 'open' })
    const r = await g.run(['--apply', '--json'])
    expect(r.result).toMatchObject({ creditAction: 'refresh-credit', creditIssue: 30, notify: '' })
    expect(g.calls.filter((c) => c[0] === 'issue' && c[1] === 'create')).toEqual([])
    expect(g.issues[0].title).toBe('Actions credit running low — $280 of $300 used (Nov 2026)')

    const h = new FakeGh().setAll(); h.usageItems = usage(10)
    h.issues.push({ number: 31, title: 'old', createdAt: '2026-10-05T00:00:00Z', labels: [{ name: LABEL_CREDIT }], state: 'open' })
    const c = await h.run(['--apply', '--json'])
    expect(c.result.creditAction).toBe('close-credit')
    const ops = h.calls.filter((x) => x[0] === 'issue' && ['comment', 'close'].includes(x[1]))
    expect(ops.map((x) => x[1])).toEqual(['comment', 'close'])
    expect(ops[0][ops[0].indexOf('--body') + 1]).toBe('New month: the Actions credit has reset. Closing.')
    expect(h.issues[0].state).toBe('closed')
  })
  it('Mac and backup overlap: two credit issues this month → the oldest is refreshed, the other closed as a duplicate', async () => {
    const g = new FakeGh().setAll()
    g.issues.push(
      { number: 30, title: 'a', createdAt: '2026-11-05T00:00:00Z', labels: [{ name: LABEL_CREDIT }], state: 'open' },
      { number: 31, title: 'b', createdAt: '2026-11-05T03:00:00Z', labels: [{ name: LABEL_CREDIT }], state: 'open' },
    )
    const { result } = await g.run(['--apply', '--json'])
    expect(result.creditIssue).toBe(30)
    expect(g.calls.find((c) => c[0] === 'issue' && c[1] === 'comment')![4]).toBe('Duplicate of #30. Closing.')
    expect(g.issues.map((i) => [i.number, i.state])).toEqual([[30, 'open'], [31, 'closed']])
  })
  it('a credit issue closed by hand this month: the next --apply run creates nothing and pops no notice', async () => {
    const g = new FakeGh().setAll()
    g.issues.push({ number: 30, title: 'a', createdAt: '2026-11-05T00:00:00Z', labels: [{ name: LABEL_CREDIT }], state: 'closed' })
    const { code, result } = await g.run(['--apply', '--json'])
    expect(code).toBe(0)
    expect(result).toMatchObject({ creditAction: 'none', notify: '' })
    expect(g.mutatingNoLabels()).toEqual([])
    expect(g.issues).toHaveLength(1)
  })
})

describe('ci:allowance CLI — the hold', () => {
  const holdIssue = (number = 40, labels = [LABEL_HOLD]) => ({ number, title: 'pause CI moves', createdAt: NOW.toISOString(), labels: labels.map((name) => ({ name })), state: 'open', body: 'Ubicloud is down' })
  it('a standalone hold, groups hosted: nothing moves; the hold notice repeats every run; the credit watch still runs; closing the issue resumes', async () => {
    const g = new FakeGh(); g.issues.push(holdIssue())
    const first = await g.run(['--apply', '--json'])
    expect(first.code).toBe(0)
    expect(first.result).toMatchObject({ ok: true, action: 'none', creditAction: 'warn-credit' })
    expect(first.result.held).toMatch(/issue #40 carries the ci-allowance:hold label/)
    expect(first.result.notify).toMatch(/^CI allowance: runner groups are on GitHub-hosted runners and the automatic move back to Ubicloud is ON HOLD \(label ci-allowance:hold on #40\) — remove the label to resume\. Actions credit/)
    const second = await g.run(['--apply', '--json'])
    expect(second.result.notify).toMatch(/ON HOLD \(label ci-allowance:hold on #40\)/)
    expect(second.result.notify).not.toMatch(/Actions credit/) // refresh-credit is silent
    expect(g.runnerWrites()).toEqual([])
    g.issues[0].state = 'closed'
    expect((await g.run(['--apply', '--json'])).result.action).toBe('switch-to-ubicloud')
    expect(g.vars.size).toBe(4)
  })
  // Catches: a forgotten hold keeps groups on billed hosted runners for days with no warning (hold #2927: 12-02 to 12-07, ~$335).
  const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600000).toISOString()
  it('a hold older than 24 h with groups on hosted → the notice carries a STALE HOLD line naming the age', async () => {
    const g = new FakeGh(); g.issues.push({ ...holdIssue(), createdAt: hoursAgo(30) })
    const { result } = await g.run(['--apply', '--json'])
    expect(result.notify).toMatch(/ON HOLD \(label ci-allowance:hold on #40\).* STALE HOLD: #40 has been open for 30 h/)
    expect(result.notify.match(/STALE HOLD/g)).toHaveLength(1)
  })
  // Catches: a fresh hold issue listed first hiding a forgotten 48 h one that also blocks the move back (the alarm measured only the first open hold).
  it('two open holds: the STALE HOLD line names the OLDEST one, whatever the list order', async () => {
    for (const order of [[2, 48], [48, 2]]) {
      const g = new FakeGh()
      order.forEach((h, i) => g.issues.push({ ...holdIssue(40 + i), createdAt: hoursAgo(h) }))
      const { result } = await g.run(['--apply', '--json'])
      expect(result.notify).toMatch(/STALE HOLD: #(40|41) has been open for 48 h/)
      expect(result.notify).toContain(`STALE HOLD: #${order[0] === 48 ? 40 : 41} `)
      expect(result.notify).toMatch(/billable hosted runs use up the Actions credit and may bill real money once the credit is spent/)
    }
  })
  // Catches: a false alarm on every normal short outage hold.
  it('a hold under 24 h → no STALE HOLD line (the plain hold notice only)', async () => {
    const g = new FakeGh(); g.issues.push({ ...holdIssue(), createdAt: hoursAgo(23) })
    const { result } = await g.run(['--apply', '--json'])
    expect(result.notify).toMatch(/ON HOLD/)
    expect(result.notify).not.toMatch(/STALE/)
  })
  // Catches: a stale-hold alarm when nothing is billed hosted (all groups already back on Ubicloud), which would nag until the label is removed.
  it('a hold older than 24 h but every group already on Ubicloud → no notice at all', async () => {
    const g = new FakeGh().setAll(); g.issues.push({ ...holdIssue(), createdAt: hoursAgo(72) })
    const { result } = await g.run(['--apply', '--json'])
    expect(result.notify).not.toMatch(/STALE|ON HOLD/)
  })
  it('the notice says the app is not connected when that is also the case', async () => {
    const g = new FakeGh(); g.installations = []; g.usageItems = usage(10); g.issues.push(holdIssue())
    const { result } = await g.run(['--json'])
    expect(result.notify).toMatch(/ON HOLD \(label ci-allowance:hold on #40\)/)
    expect(result.notify).toMatch(/Ubicloud app is also not connected/)
  })
  it('the hold label on the warning issue holds too, and that issue is never closed', async () => {
    const g = new FakeGh(); g.usageItems = usage(10)
    g.issues.push(holdIssue(41, [LABEL_WARNING, LABEL_HOLD]))
    const { result } = await g.run(['--apply', '--json'])
    expect(result.held).toMatch(/issue #41 carries/)
    expect(g.runnerWrites()).toEqual([])
    const g2 = new FakeGh().setAll(); g2.usageItems = usage(10); g2.issues.push(holdIssue(41, [LABEL_WARNING, LABEL_HOLD]))
    await g2.run(['--apply', '--json'])
    expect(g2.issues[0].state).toBe('open')
  })
  it('a hold below the credit thresholds: held in the JSON and the dry-run text, notify empty, nothing to do', async () => {
    const g = new FakeGh().setAll(); g.usageItems = usage(10); g.issues.push(holdIssue(44))
    const { result } = await g.run(['--json'])
    expect(result).toMatchObject({ ok: true, action: 'none', notify: '' })
    expect(result.held).toMatch(/issue #44 carries/)
    expect((await g.run([])).lines.join('\n')).toMatch(/hold: issue #44 carries/)
  })
  it('a hold does not hide an unreachable app with groups still on Ubicloud: the unreachable issue is raised, nothing moved', async () => {
    const g = new FakeGh().setAll(); g.vars.delete('CI_RUNNER_DB'); g.installations = []; g.usageItems = usage(10)
    g.issues.push(holdIssue())
    const { result } = await g.run(['--apply', '--json'])
    expect(result).toMatchObject({ action: 'ubicloud-unreachable', applied: true })
    expect(g.runnerWrites()).toEqual([])
    expect(g.issues.find((i) => i.labels[0].name === LABEL_WARNING)!.title).toMatch(/CI is on Ubicloud but the Ubicloud app no longer counts as connected/)
  })
})

describe('ci:allowance CLI — Ubicloud unreachable', () => {
  const allUbi = (usageUsd: number) => {
    const g = new FakeGh().setAll(); g.usageItems = usage(usageUsd)
    g.installations = []
    return g
  }
  it.each([90, 10])('at $%i (no usage gate): opens ONE issue that says CI is on Ubicloud, with the runbook; notify says so; no variable touched', async (usd) => {
    const g = allUbi(usd)
    const { code, result } = await g.run(['--apply', '--json'])
    expect(code).toBe(0)
    expect(result).toMatchObject({ ok: true, action: 'ubicloud-unreachable', applied: true, ubicloudConnected: false })
    expect(g.issues).toHaveLength(1)
    expect(g.issues[0].labels[0].name).toBe(LABEL_WARNING)
    expect(g.issues[0].title).toMatch(/CI is on Ubicloud but the Ubicloud app no longer counts as connected/)
    const body = g.issues[0].body as string
    expect(body).not.toMatch(/nothing was changed|Can't move/)
    expect(body).toContain('no Ubicloud app installation')
    expect(body).toContain('Runner group(s) CHECKS, LIGHT, DB, BROWSER are set to Ubicloud')
    expect(body).toContain(LABEL_HOLD)
    expect(body).toContain('npm run ci:runner -- hosted all --requeue')
    expect(result.notify).toMatch(/CI is on Ubicloud.*no longer counts as connected.*Queued.*hold label.*hosted all --requeue/)
    expect(result.notify).not.toMatch(/could NOT move|connect the Ubicloud app to eaglewatch-ph now/)
    expect(g.runnerWrites()).toEqual([])
  })
  it('a second run refreshes (title and body) the same issue and opens no duplicate', async () => {
    const g = allUbi(90)
    await g.run(['--apply', '--json'])
    const { result } = await g.run(['--apply', '--json'])
    expect(result).toMatchObject({ action: 'ubicloud-unreachable', issue: 100 })
    expect(g.issues).toHaveLength(1)
    expect(g.calls.find((c) => c[0] === 'issue' && c[1] === 'edit')).toContain('--title')
  })
  it('reconnecting the app closes the issue', async () => {
    const g = allUbi(90)
    await g.run(['--apply', '--json'])
    g.installations = [{ id: 11, app_slug: 'ubicloud-runners', repository_selection: 'all', suspended_at: null }]
    const { result } = await g.run(['--apply', '--json'])
    expect(result.action).toBe('close-warning')
    expect(g.issues[0].state).toBe('closed')
  })
  it('with a group hosted: blocked-not-connected with the "can\'t move" issue, which also names the groups still on Ubicloud', async () => {
    const g = allUbi(90); g.vars.delete('CI_RUNNER_LIGHT')
    const { result } = await g.run(['--apply', '--json'])
    expect(result.action).toBe('blocked-not-connected')
    expect(g.issues[0].title).toMatch(/^Can't move CI to Ubicloud/)
    expect(g.issues[0].body).toMatch(/Runner group\(s\) LIGHT are on GitHub-hosted runners/)
    expect(g.issues[0].body).toMatch(/Groups still on Ubicloud.*CHECKS, DB, BROWSER/)
  })
  it('the credit issue is independent: at $270 it is raised alongside the unreachable issue', async () => {
    const g = allUbi(270)
    const { result } = await g.run(['--apply', '--json'])
    expect(result).toMatchObject({ action: 'ubicloud-unreachable', creditAction: 'warn-credit' })
    expect(g.issues.map((i) => i.labels[0].name).sort()).toEqual([LABEL_CREDIT, LABEL_WARNING].sort())
  })
})

// ---- two runners: the Mac check (main) and the GitHub backup (--standby) ---------------------

describe('ci:allowance --standby usage', () => {
  it.each([['--standby'], ['--standby='], ['--standby=0'], ['--standby=abc'], ['--standby=1441'], ['--standby=-5'], ['--standby=1.5'], ['--standby=200 '], ['--standby=0200']])('%s is a usage error (exit 2, nothing called)', async (flag) => {
    const g = new FakeGh()
    const { code } = await g.run(['--apply', '--json', flag])
    expect(code).toBe(2)
    expect(g.calls).toEqual([])
  })
  it('two --standby flags are a usage error', async () => {
    const g = new FakeGh()
    expect((await g.run(['--standby=10', '--standby=20'])).code).toBe(2)
  })
  it.each([['--standby=1'], ['--standby=200'], ['--standby=1440']])('%s is accepted', async (flag) => {
    const g = new FakeGh()
    expect((await g.run(['--json', flag])).code).toBe(0)
  })
  it('a failing lookup under --standby still exits 1 and writes nothing', async () => {
    const g = new FakeGh(); g.failOn = /^api \/enterprises\//
    g.heartbeat = new Date(NOW.getTime() - 60_000).toISOString() // even a fresh heartbeat does not hide a broken token
    const { code, result } = await g.run(['--apply', '--json', '--standby=200'])
    expect(code).toBe(1)
    expect(result.ok).toBe(false)
    expect(g.mutating()).toEqual([])
    expect(g.heartbeatWrites()).toEqual([])
    expect(g.calls.some((c) => c[0] === 'variable' && c[1] === 'get')).toBe(false) // never reached the heartbeat
  })
})

describe('ci:allowance two runners', () => {
  const writesAll = (g: { calls: string[][] }) => g.calls.filter((c) =>
    (c[0] === 'issue' && ['create', 'edit', 'comment', 'close'].includes(c[1])) || (c[0] === 'variable' && ['set', 'delete'].includes(c[1])) ||
    (c[0] === 'label' && c[1] === 'create') || (c[0] === 'run' && ['cancel', 'rerun'].includes(c[1])))
  const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString()

  it('two runners, same figures, act once: the second --apply run sees the first one\'s work and does nothing (drift)', async () => {
    const g = new FakeGh(); g.usageItems = usage(10) // all hosted, no credit action
    const first = await g.run(['--apply', '--json'])
    expect(first.result.action).toBe('switch-to-ubicloud')
    for (const v of ['CHECKS', 'LIGHT', 'DB', 'BROWSER']) expect(g.calls.filter((c) => c[0] === 'variable' && c[1] === 'set' && c[2] === `CI_RUNNER_${v}`), v).toHaveLength(1)
    const mark = g.calls.length
    const second = await g.run(['--apply', '--json'])
    expect(second.code).toBe(0)
    expect(second.result.action).toBe('none')
    expect(g.calls.slice(mark).filter((c) => c[0] === 'issue' && ['create', 'edit', 'comment', 'close'].includes(c[1]))).toEqual([])
    expect(g.runnerWrites(mark)).toEqual([])
  })
  it('with the credit low, the second run only refreshes the one credit issue (no second issue)', async () => {
    const g = new FakeGh() // $280
    await g.run(['--apply', '--json'])
    const mark = g.calls.length
    const second = await g.run(['--apply', '--json'])
    expect(second.result).toMatchObject({ action: 'none', creditAction: 'refresh-credit' })
    expect(g.calls.slice(mark).filter((c) => c[0] === 'issue' && ['create', 'comment', 'close'].includes(c[1]))).toEqual([])
    expect(g.issues).toHaveLength(1)
  })
  it('the same for the warning path: a second --apply run opens no second warning issue', async () => {
    const g = new FakeGh(); g.installations = []; g.usageItems = usage(10) // app missing, groups hosted
    const first = await g.run(['--apply', '--json'])
    expect(first.result.action).toBe('blocked-not-connected')
    const second = await g.run(['--apply', '--json'])
    expect(second.result.action).toBe('blocked-not-connected')
    expect(g.issues).toHaveLength(1)
    expect(g.calls.filter((c) => c[0] === 'issue' && c[1] === 'create')).toHaveLength(1)
  })

  it('a fresh heartbeat: the standby run makes NO write of any kind (credit and retire included), exits 0, still reports the decision', async () => {
    const h = new FakeGh(); h.heartbeat = minutesAgo(90)
    h.issues.push({ number: 2213, title: 's', createdAt: '2026-11-05T00:00:00Z', labels: [{ name: LABEL_SWITCHED }], state: 'open' })
    const { code, result } = await h.run(['--apply', '--json', '--standby=200'])
    expect(code).toBe(0)
    expect(writesAll(h)).toEqual([])
    expect(result).toMatchObject({ ok: true, applied: false, action: 'switch-to-ubicloud', creditAction: 'warn-credit', heartbeat: null })
    expect(result.standby).toMatchObject({ fresh: true, ageMin: 90, thresholdMin: 200, heartbeatAt: minutesAgo(90) })
    expect(h.vars.size).toBe(0)
    expect(h.issues).toHaveLength(1)
    expect(h.issues[0].state).toBe('open')
    expect(h.heartbeat).toBe(minutesAgo(90)) // not touched
  })
  it('standby reads the lookups first and the heartbeat before any write', async () => {
    const g = new FakeGh(); g.heartbeat = minutesAgo(10)
    await g.run(['--apply', '--json', '--standby=200'])
    const getAt = g.calls.findIndex((c) => c[0] === 'variable' && c[1] === 'get')
    expect(getAt).toBeGreaterThan(g.calls.findIndex((c) => c[0] === 'issue' && c[1] === 'list'))
    expect(g.calls[getAt]).toEqual(['variable', 'get', HEARTBEAT_VARIABLE, '--json', 'value', '--repo', 'eaglewatch-ph/eaglewatch'])
  })
  it('text mode prints the standby line (fresh: not acting)', async () => {
    const g = new FakeGh(); g.heartbeat = minutesAgo(45)
    const { lines } = await g.run(['--apply', '--standby=200'])
    expect(lines).toContain('standby: the main check ran 45 min ago (under 200) — not acting')
  })
  it.each([
    ['missing', null, /no heartbeat recorded/],
    ['garbage', 'yesterday-ish', /not a readable date/],
    ['older than 200 min', minutesAgo(200), /over 200/],
    ['more than 5 min in the future', minutesAgo(-6), /future/],
  ])('a %s heartbeat: the standby run acts exactly like a normal --apply run and does not write the heartbeat', async (_n, hb, why) => {
    const g = new FakeGh(); g.heartbeat = hb as string | null
    const { code, result, lines } = await g.run(['--apply', '--standby=200', '--json'])
    expect(code).toBe(0)
    expect(result).toMatchObject({ ok: true, action: 'switch-to-ubicloud', applied: true, heartbeat: null })
    expect(result.standby.fresh).toBe(false)
    expect(result.standby.reason).toMatch(why)
    expect(g.issues).toHaveLength(1)
    expect([...g.vars.keys()].sort()).toEqual(['CI_RUNNER_BROWSER', 'CI_RUNNER_CHECKS', 'CI_RUNNER_DB', 'CI_RUNNER_LIGHT'])
    expect(g.heartbeatWrites()).toEqual([])
    expect(g.heartbeat).toBe(hb)
    expect(lines).toHaveLength(1)
  })
  it('an unreadable heartbeat (the get fails) counts as missing', async () => {
    const g = new FakeGh(); g.heartbeat = minutesAgo(5)
    g.failOn = /^variable get/
    const { result } = await g.run(['--apply', '--standby=200', '--json'])
    expect(result.standby).toMatchObject({ fresh: false })
    expect(result.applied).toBe(true)
  })
  it('not fresh, text mode: prints why and that it acts as the backup', async () => {
    const g = new FakeGh()
    const { lines } = await g.run(['--apply', '--standby=200'])
    expect(lines).toContain('standby: no recent main check (no heartbeat recorded) — acting as the backup')
  })
  it('without --apply, --standby only reports the state: nothing is written either way', async () => {
    const g = new FakeGh()
    const { code, result } = await g.run(['--json', '--standby=200'])
    expect(code).toBe(0)
    expect(result).toMatchObject({ applied: false, action: 'switch-to-ubicloud', heartbeat: null })
    expect(result.standby.fresh).toBe(false)
    expect(writesAll(g)).toEqual([])
  })
  it('an absent --standby leaves result.standby null', async () => {
    expect((await new FakeGh().run(['--json'])).result.standby).toBeNull()
  })
})

describe('ci:allowance heartbeat', () => {
  it('an ok --apply run (drift) writes the injected time as its LAST step', async () => {
    const g = new FakeGh()
    const { code, result } = await g.run(['--apply', '--json'])
    expect(code).toBe(0)
    expect(g.heartbeat).toBe(NOW.toISOString())
    expect(result.heartbeat).toBe('written')
    expect(g.calls[g.calls.length - 1]).toEqual(['variable', 'set', HEARTBEAT_VARIABLE, '--body', NOW.toISOString(), '--repo', 'eaglewatch-ph/eaglewatch'])
    expect(g.heartbeatWrites()).toHaveLength(1)
  })
  it('action none writes it too (the main runner checked)', async () => {
    const g = new FakeGh().setAll(); g.usageItems = usage(10)
    const { result } = await g.run(['--apply', '--json'])
    expect(result.action).toBe('none')
    expect(g.heartbeat).toBe(NOW.toISOString())
    expect(result.heartbeat).toBe('written')
  })
  it('a warning run writes it too', async () => {
    const g = new FakeGh(); g.installations = []
    const { result } = await g.run(['--apply', '--json'])
    expect(result.action).toBe('blocked-not-connected')
    expect(result.heartbeat).toBe('written')
  })
  it('a dry run never writes it', async () => {
    const g = new FakeGh()
    expect((await g.run(['--json'])).result.heartbeat).toBeNull()
    expect(g.heartbeatWrites()).toEqual([])
  })
  it.each([
    ['a failed issue lookup', (g: FakeGh) => { g.failOn = /^issue list/ }],
    ['a failed billing lookup', (g: FakeGh) => { g.failOn = /^api \/enterprises\// }],
    ['a part-failed apply', (g: FakeGh) => { g.failSet = 'CI_RUNNER_DB' }],
  ])('%s (exit 1) never writes it', async (_n, breakIt) => {
    const g = new FakeGh(); breakIt(g)
    const { code } = await g.run(['--apply', '--json'])
    expect(code).toBe(1)
    expect(g.heartbeatWrites()).toEqual([])
    expect(g.heartbeat).toBeNull()
  })
  it('a standby run never writes it, whether it acted or stood by', async () => {
    const acted = new FakeGh()
    await acted.run(['--apply', '--json', '--standby=200'])
    expect(acted.heartbeatWrites()).toEqual([])
    const stood = new FakeGh(); stood.heartbeat = NOW.toISOString()
    await stood.run(['--apply', '--json', '--standby=200'])
    expect(stood.heartbeatWrites()).toEqual([])
  })
  it('a failing heartbeat write leaves exit 0 and notify unchanged and reports heartbeat: failed', async () => {
    const ok1 = new FakeGh()
    const withWrite = await ok1.run(['--apply', '--json'])
    const g = new FakeGh(); g.failSet = HEARTBEAT_VARIABLE
    const { code, result, lines } = await g.run(['--apply', '--json'])
    expect(code).toBe(0)
    expect(result.heartbeat).toBe('failed')
    expect(result.ok).toBe(true)
    expect(result.notify).toBe(withWrite.result.notify)
    expect(lines).toHaveLength(1)
    const text = await new (class extends FakeGh { constructor() { super(); this.failSet = HEARTBEAT_VARIABLE } })().run(['--apply'])
    expect(text.lines.some((l) => /^heartbeat: could not record/.test(l))).toBe(true)
  })
})
