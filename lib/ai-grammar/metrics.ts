// Pure, client-safe shaping + formatting for the Settings tab's "Usage this
// month (PHT)" section: per report type and stage, how many AI calls ran, what
// they cost, how many failed and how long a call takes. No server-only import
// — settings.ts fetches the RPC rows, this module turns them into view data.
//
// A "check" here is one row of ai_grammar_runs = one Claude call. A refusal
// retried on the fallback model writes a SECOND row (review.ts reserves it as
// its own run), so the wait is labelled "per call", not "per check".
import { addMonthsPHT } from '@/lib/datetime/pht'
import { GRAMMAR_KINDS, isGrammarKind, type GrammarKind } from './kinds'

export type MetricsStage = 'review' | 'filing'

/** Which Anthropic key (so which account) the calls used: 'main' = ANTHROPIC_API_KEY, 'uir' = ANTHROPIC_API_KEY_UIR. */
export type MetricsApiKey = 'main' | 'uir'

/** The account behind each key, as plain strings read server-side (settings page):
 *  the account email from ANTHROPIC_API_KEY_ACCOUNT / ANTHROPIC_API_KEY_UIR_ACCOUNT, else "main key" / "UIR key". */
export type ApiKeyAccounts = Record<MetricsApiKey, string>

const API_KEYS: readonly MetricsApiKey[] = ['main', 'uir']

/** One ai_grammar_month_metrics row (numbers already coerced). */
export type MetricsRow = {
  kind: GrammarKind
  stage: MetricsStage
  path: 'live' | 'batch'
  /** The EFFECTIVE key (the RPC falls back by kind/date for legacy rows that never recorded one). */
  apiKey: MetricsApiKey
  calls: number
  okCalls: number
  failedCalls: number
  costUsd: number
  /** Report-wide (kind/stage/path, all keys together): identical on every api_key row of a group. */
  latencyN: number
  p50Ms: number | null
  p90Ms: number | null
}

export type MonthProgress = { day: number; daysInMonth: number }

/** Plain data across the Server→Client boundary. `available: false` = the RPC
 *  is missing (code deployed before the migration) or the read failed. */
export type GrammarMetrics =
  | { available: false }
  | { available: true; rows: MetricsRow[]; month: MonthProgress }

/** Wait is shown only from this many successful live calls up. */
export const MIN_LATENCY_SAMPLE = 5
/** Month-end projection turns amber above this share of the cap. */
export const PROJECTION_WARN_SHARE = 0.8

const STAGES: readonly MetricsStage[] = ['review', 'filing']

export const KIND_TITLES: Record<GrammarKind, string> = {
  ci: 'Critical Incidents', uir: 'UIRs', ias: 'IAS records', inspection: 'Inspections', dar: 'DAR',
}

type RawRow = Record<string, unknown>

const num = (v: unknown): number => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}
const numOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** Coerce raw RPC rows (bigint/numeric arrive as strings or numbers); rows of
 *  an unknown kind/stage/path are dropped. The RPC returns one row per
 *  kind/stage/path/api_key, so a report type can have several rows per path. */
export function shapeMetricRows(raw: unknown): MetricsRow[] {
  if (!Array.isArray(raw)) return []
  const out: MetricsRow[] = []
  for (const r of raw as RawRow[]) {
    if (!isGrammarKind(r.kind)) continue
    if (r.stage !== 'review' && r.stage !== 'filing') continue
    if (r.path !== 'live' && r.path !== 'batch') continue
    out.push({
      kind: r.kind, stage: r.stage, path: r.path,
      // A missing/unknown api_key (an RPC from before the column) is the main key — everything billed it then.
      apiKey: r.api_key === 'uir' ? 'uir' : 'main',
      calls: num(r.calls), okCalls: num(r.ok_calls), failedCalls: num(r.failed_calls), costUsd: num(r.cost_usd),
      latencyN: num(r.latency_n), p50Ms: numOrNull(r.latency_p50_ms), p90Ms: numOrNull(r.latency_p90_ms),
    })
  }
  return out
}

/** Day of the PHT month (1-based) and the month's length, from a `YYYY-MM-DD` PHT date. */
export function monthProgress(todayPht: string): MonthProgress {
  const [y, m, d] = todayPht.split('-').map(Number)
  return { day: d, daysInMonth: new Date(Date.UTC(y, m, 0)).getUTCDate() }
}

export type MetricsReportRow = {
  key: string
  kind: GrammarKind
  stage: MetricsStage
  title: string
  liveCalls: number
  batchCalls: number
  costUsd: number
  failedCalls: number
  /** failed ÷ finished (ok + failed) calls; pending calls are in neither. null when none finished. */
  failedPct: number | null
  /** Typical (p50) and "most" (p90) wait in ms, or null below MIN_LATENCY_SAMPLE. */
  p50Ms: number | null
  p90Ms: number | null
  latencyN: number
}

export type MetricsGroup = { stage: MetricsStage; heading: 'At review' | 'At filing'; rows: MetricsReportRow[] }

/** One row per report type + stage that has calls this month or a seeded switch
 *  (`seededKeys` are switch keys like `uir_review`), grouped At review / At filing. */
export function buildMetricsGroups(rows: MetricsRow[], seededKeys: readonly string[]): MetricsGroup[] {
  return STAGES.map((stage) => {
    const heading = stage === 'review' ? ('At review' as const) : ('At filing' as const)
    const out: MetricsReportRow[] = []
    for (const kind of GRAMMAR_KINDS) {
      const mine = rows.filter((r) => r.kind === kind && r.stage === stage)
      const calls = mine.reduce((n, r) => n + r.calls, 0)
      if (calls === 0 && !seededKeys.includes(`${kind}_${stage}`)) continue
      // One row per key within a path (a UIR switching keys has two): sum the counts. The wait is
      // NOT per key: the RPC computes latency_n / p50 / p90 per kind/stage/path across every key and
      // repeats the same values on each key's row, so read it once from any live row (never sum it).
      const liveRows = mine.filter((r) => r.path === 'live')
      const live: MetricsRow | undefined = liveRows[0]
      const liveCalls = liveRows.reduce((n, r) => n + r.calls, 0)
      const batchCalls = mine.filter((r) => r.path === 'batch').reduce((n, r) => n + r.calls, 0)
      const ok = mine.reduce((n, r) => n + r.okCalls, 0)
      const failed = mine.reduce((n, r) => n + r.failedCalls, 0)
      const enough = !!live && live.latencyN >= MIN_LATENCY_SAMPLE && live.p50Ms !== null && live.p90Ms !== null
      out.push({
        key: `${kind}_${stage}`, kind, stage, title: KIND_TITLES[kind],
        liveCalls, batchCalls,
        costUsd: mine.reduce((n, r) => n + r.costUsd, 0),
        failedCalls: failed,
        failedPct: ok + failed > 0 ? (failed / (ok + failed)) * 100 : null,
        p50Ms: enough ? live!.p50Ms : null,
        p90Ms: enough ? live!.p90Ms : null,
        latencyN: live?.latencyN ?? 0,
      })
    }
    return { stage, heading, rows: out }
  }).filter((g) => g.rows.length > 0)
}

export type AccountUsage = { apiKey: MetricsApiKey; label: string; calls: number; costUsd: number }

/** Calls and spend per Anthropic account in a window, main first, only accounts with
 *  any calls or spend. `labels` are the plain account strings (emails or fallbacks). */
export function buildAccountUsage(rows: MetricsRow[], labels: ApiKeyAccounts): AccountUsage[] {
  return API_KEYS.map((apiKey) => {
    const mine = rows.filter((r) => r.apiKey === apiKey)
    return { apiKey, label: labels[apiKey], calls: mine.reduce((n, r) => n + r.calls, 0), costUsd: mine.reduce((n, r) => n + r.costUsd, 0) }
  }).filter((a) => a.calls > 0 || a.costUsd > 0)
}

export function formatUsd(n: number): string {
  return `$${n.toFixed(2)}`
}

/** "N live · M overnight"; the overnight part only when there are batch calls. */
export function formatCalls(liveCalls: number, batchCalls: number): string {
  return batchCalls > 0 ? `${liveCalls} live · ${batchCalls} overnight` : `${liveCalls} live`
}

/** Seconds, one decimal under 10 s, whole seconds from 10 s up ("4.2 s", "12 s"). */
export function formatSeconds(ms: number): string {
  const s = ms / 1000
  return s < 10 ? `${s.toFixed(1)} s` : `${Math.round(s)} s`
}

/** "3 (12%)" — the % only when something failed; "<1%" for a sliver. */
export function formatFailures(failedCalls: number, failedPct: number | null): string {
  if (failedCalls <= 0) return '0'
  if (failedPct === null) return String(failedCalls)
  const pct = failedPct < 1 ? '<1%' : `${Math.round(failedPct)}%`
  return `${failedCalls} (${pct})`
}

export type Projection = { projectedUsd: number; warn: boolean }

/** Month-end spend if the pace so far holds: spend ÷ days elapsed × days in the
 *  month (today counts as elapsed). `warn` when it would pass 80% of a positive cap.
 *  Feed it the budget line's live spend (BudgetState.spendUsd), never a sum of the
 *  usage rows: the rows are a request-time snapshot, so after a batch release the
 *  forecast would contradict the budget line right above it. */
export function projectMonthEnd(spendUsd: number, capUsd: number, month: MonthProgress): Projection {
  const day = Math.min(Math.max(month.day, 1), month.daysInMonth)
  const projectedUsd = (spendUsd / day) * month.daysInMonth
  return { projectedUsd, warn: capUsd > 0 && projectedUsd > capUsd * PROJECTION_WARN_SHARE }
}

// ---- Spend by month (PHT): the last six months, one pivot table. ----

/** How many PHT months (current included) the history table covers. */
export const SPEND_HISTORY_MONTHS = 6

/** One PHT month's RPC rows; `month` is a `YYYY-MM` key. */
export type SpendMonth = { month: string; rows: MetricsRow[] }

/** Newest month first. `available: false` = any month's read failed (or the RPC
 *  is missing) — the tab then hides the section rather than show a gappy table. */
export type GrammarSpendHistory =
  | { available: false }
  | { available: true; months: SpendMonth[] }

/** `YYYY-MM` keys of the last `count` PHT months, newest first, from a `YYYY-MM-DD`
 *  PHT date. Shifts from the 1st of the month so a 31st never overflows
 *  (invariant #5: PHT helper, no setUTC* math here). */
export function spendHistoryMonthKeys(todayPht: string, count: number = SPEND_HISTORY_MONTHS): string[] {
  const first = `${todayPht.slice(0, 7)}-01`
  return Array.from({ length: count }, (_, i) => addMonthsPHT(first, -i).slice(0, 7))
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

/** "2026-11" → "Nov 2026". */
export function spendMonthLabel(month: string): string {
  const [y, m] = month.split('-').map(Number)
  return `${MONTH_NAMES[m - 1] ?? month} ${y}`
}

export type SpendColumn = { key: string; kind: GrammarKind; stage: MetricsStage; title: string; heading: 'At review' | 'At filing' }
export type SpendRow = {
  month: string; label: string
  /** USD per column key; 0 where the month had none. */
  costs: Record<string, number>
  /** USD per account column (see SpendTable.accounts); 0 where the month had none. */
  accountCosts: Record<MetricsApiKey, number>
  totalUsd: number
}
export type SpendTable = {
  columns: SpendColumn[]
  /** One total column per Anthropic account that had spend or calls in the window, shown before Total.
   *  Empty unless MORE THAN ONE account is in use: a single account would just repeat Total
   *  (the Usage section still names it). */
  accounts: { apiKey: MetricsApiKey; label: string }[]
  rows: SpendRow[]
}

/** Pivot months → one row per month, one column per report type + stage that had
 *  any spend or calls anywhere in the window (At review columns first, as in
 *  Usage this month), live and overnight batch costs summed. Row order is kept. */
export function buildSpendTable(months: SpendMonth[], labels: ApiKeyAccounts): SpendTable {
  const columns: SpendColumn[] = []
  for (const stage of STAGES) {
    for (const kind of GRAMMAR_KINDS) {
      const used = months.some((m) => m.rows.some((r) => r.kind === kind && r.stage === stage && (r.costUsd > 0 || r.calls > 0)))
      if (!used) continue
      columns.push({ key: `${kind}_${stage}`, kind, stage, title: KIND_TITLES[kind], heading: stage === 'review' ? 'At review' : 'At filing' })
    }
  }
  const used = API_KEYS.filter((k) => months.some((m) => m.rows.some((r) => r.apiKey === k && (r.costUsd > 0 || r.calls > 0))))
  const accounts = used.length > 1 ? used.map((apiKey) => ({ apiKey, label: labels[apiKey] })) : []
  const rows = months.map((m) => {
    const costs: Record<string, number> = Object.fromEntries(columns.map((c) => [c.key, 0]))
    const accountCosts: Record<MetricsApiKey, number> = { main: 0, uir: 0 }
    for (const r of m.rows) {
      costs[`${r.kind}_${r.stage}`] = (costs[`${r.kind}_${r.stage}`] ?? 0) + r.costUsd
      accountCosts[r.apiKey] += r.costUsd
    }
    return { month: m.month, label: spendMonthLabel(m.month), costs, accountCosts, totalUsd: columns.reduce((n, c) => n + costs[c.key], 0) }
  })
  return { columns, accounts, rows }
}
