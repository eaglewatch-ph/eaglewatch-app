// lib/sa-payroll/queue.ts
//
// Filter / sort / pagination vocabulary for the SA Payroll Approval queue
// (/dashboard/reports/admin/sa-payroll). Shared by the server page and the CSV
// export action so both describe the SAME set — an export that silently ignored
// the active filters would hand a reviewer a different list than the one on
// screen.
//
// Everything reads from `v_sa_payroll_dmc_rows` (migration
// 20260818100000_sa_payroll_queue_views.sql), whose `queue_status` column folds
// the pending/draft distinction into one value. No caller should re-derive
// "pending AND submitted_at IS NULL" by hand.

import { UUID_RE } from '@/lib/uuid'
import { phtDateOf } from '@/lib/datetime/pht'

/** Section ids — equal to `v_sa_payroll_dmc_rows.queue_status` values. */
export const SA_PAYROLL_SECTIONS = ['pending', 'approved', 'denied', 'draft'] as const
export type SaPayrollSection = (typeof SA_PAYROLL_SECTIONS)[number]

/** URL param carrying each section's page number, e.g. `?pending_page=2`. */
export function sectionPageParam(section: string): string {
  return `${section}_page`
}

/**
 * Sortable columns. Every key is a real column on the view, so the sort applies
 * across the whole filtered set inside Postgres — not just the visible page.
 * Anything else in `?sort=` falls back to DEFAULT_SORT.
 */
export const SA_PAYROLL_SORT_COLUMNS = new Set([
  'sa_name',
  'period_start',
  'total_mcdo_hours',
  'total_operation_hours',
  'total_admin_hours',
  'total_hours',
  'submitted_at',
  'reviewed_at',
  'created_at',
])

/**
 * Default ordering: newest payroll period first, then SA name. Deliberately not
 * `submitted_at desc` — 3 of the 4 sections have no submitted_at at all (drafts
 * are auto-created when an SA opens the page), so that ordering degenerates to
 * the id tiebreak for most of the queue.
 */
export const DEFAULT_SORT = { key: 'period_start', dir: 'desc' as const }

/** Rows-per-page allowlist — mirrors the shell's DEFAULT_PER_PAGE_OPTIONS so a
 *  hand-edited URL can't ask for 10,000 rows per section. */
export const PER_PAGE_OPTIONS = [5, 10, 25, 50, 100] as const
export const DEFAULT_PER_PAGE = 25

export function parsePerPage(raw: string | undefined | null): number {
  const n = parseInt(raw ?? '', 10)
  return (PER_PAGE_OPTIONS as readonly number[]).includes(n) ? n : DEFAULT_PER_PAGE
}

export function parsePage(raw: string | undefined | null): number {
  const n = parseInt(raw ?? '1', 10)
  return Number.isFinite(n) && n > 0 ? n : 1
}

/** Quick lenses — the FilterBar's single-select type pills. */
export const SA_PAYROLL_LENSES = ['current_period', 'overdue', 'has_hours', 'submitted_early'] as const
export type SaPayrollLens = (typeof SA_PAYROLL_LENSES)[number]

export const LENS_LABELS: Record<SaPayrollLens, string> = {
  current_period: 'Current period',
  overdue: 'Never submitted, past deadline',
  has_hours: 'With hours',
  submitted_early: 'Submitted early',
}

export type SaPayrollFilter = {
  /** SA name / guard-code substring. */
  q: string
  periodId: string | null
  saId: string | null
  reviewerId: string | null
  /** Inclusive bounds on the payroll period's start date (yyyy-mm-dd). */
  from: string | null
  to: string | null
  lens: SaPayrollLens | null
  /**
   * Include periods that have not started yet. Defaults to FALSE, i.e. the queue
   * hides them — a DMC for a period beginning next month is not work, and the
   * SA cannot submit it either, so it only inflates the counts. Opt back in with
   * `?future=1` (the toggle in the filter band); unlike the other filters, TRUE
   * is the non-default, so that is the state that earns a chip.
   */
  includeFuture: boolean
}

const EMPTY_FILTER: SaPayrollFilter = {
  q: '', periodId: null, saId: null, reviewerId: null, from: null, to: null, lens: null,
  includeFuture: false,
}

function cleanDate(raw: string | undefined | null): string | null {
  return raw && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null
}

function cleanUuid(raw: string | undefined | null): string | null {
  return raw && UUID_RE.test(raw)
    ? raw
    : null
}

/** Parse the URL search params into a validated filter. Unrecognised values are
 *  dropped rather than passed to PostgREST — a malformed uuid would otherwise
 *  make the whole query error out and blank the page. */
export function parseSaPayrollFilter(sp: Record<string, string | undefined>): SaPayrollFilter {
  const lensRaw = sp.lens as SaPayrollLens | undefined
  return {
    ...EMPTY_FILTER,
    q: (sp.q ?? '').trim(),
    periodId: cleanUuid(sp.period),
    saId: cleanUuid(sp.sa),
    reviewerId: cleanUuid(sp.reviewer),
    from: cleanDate(sp.from),
    to: cleanDate(sp.to),
    lens: lensRaw && (SA_PAYROLL_LENSES as readonly string[]).includes(lensRaw) ? lensRaw : null,
    includeFuture: sp.future === '1',
  }
}

export function isFilterActive(f: SaPayrollFilter): boolean {
  return !!(f.q || f.periodId || f.saId || f.reviewerId || f.from || f.to || f.lens || f.includeFuture)
}

/**
 * The filter's URL params, ready to merge into a Prev/Next href. Every filter
 * that narrowed the view must ride along, or paging to page 2 silently drops
 * back to the unfiltered list.
 */
export function filterParams(f: SaPayrollFilter): Record<string, string> {
  const out: Record<string, string> = {}
  if (f.q) out.q = f.q
  if (f.periodId) out.period = f.periodId
  if (f.saId) out.sa = f.saId
  if (f.reviewerId) out.reviewer = f.reviewerId
  if (f.from) out.from = f.from
  if (f.to) out.to = f.to
  if (f.lens) out.lens = f.lens
  if (f.includeFuture) out.future = '1'
  return out
}

/** Build a `?a=b&c=d` href from a base param map plus overrides. Empty values
 *  are dropped so a cleared filter leaves no `&q=` stub behind. */
export function buildHref(
  base: Record<string, string | undefined>,
  overrides: Record<string, string | undefined> = {},
): string {
  const params = new URLSearchParams()
  for (const [k, v] of Object.entries({ ...base, ...overrides })) {
    if (v !== undefined && v !== '') params.set(k, v)
  }
  const qs = params.toString()
  return qs ? `?${qs}` : '?'
}

/** Columns the search box matches. SA names are stored "Last, First M." so a
 *  comma is common input — the tokenizer below turns it into a separator, which
 *  is why "puleya, pugufo" and "pugufo puleya" both work. */
export const SA_PAYROLL_SEARCH_COLUMNS = ['sa_name', 'sa_guard_code'] as const

// One `.or()` group per token, so an unbounded paste would push the URL toward
// the truncation limit that bites `.in()` filters (CLAUDE.md hard rule). Six is
// far past any real search. Mirrors lib/website-leads/search.ts.
const MAX_TOKENS = 6

/**
 * Split a typed search into ILIKE-ready tokens. `,` `(` `)` are separators in
 * PostgREST `.or()` syntax and `\` is its escape character, so all four become
 * whitespace; `%` and `_` ARE escaped so they match literally instead of
 * silently turning the token into a wildcard.
 */
export function tokenizeSaPayrollSearch(q: string | null | undefined): string[] {
  if (!q) return []
  return q
    .replace(/[,()\\]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .map((t) => t.replace(/[%_]/g, (m) => `\\${m}`))
    .slice(0, MAX_TOKENS)
}

/** The `.or()` expression for one token: that token against every column. */
export function saPayrollSearchOrExpr(token: string, columns: readonly string[] = SA_PAYROLL_SEARCH_COLUMNS): string {
  return columns.map((c) => `${c}.ilike.%${token}%`).join(',')
}

/**
 * Free-text search over the SA's name and guard code. Tokens AND together,
 * columns OR within a token — repeated `.or()` calls AND in PostgREST — so
 * "pugufo puleya" narrows instead of widening.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function applySaPayrollSearch(query: any, q: string): any {
  let out = query
  for (const t of tokenizeSaPayrollSearch(q)) out = out.or(saPayrollSearchOrExpr(t))
  return out
}

/**
 * Apply every filter EXCEPT the section's own queue_status predicate (the
 * caller adds that, or omits it for the export's whole-queue pass).
 *
 * `today` is passed in rather than read from the clock so the two lenses that
 * depend on "now" stay deterministic in tests and identical between the page
 * render and the export that follows it. Pass `todayPHT()`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function applySaPayrollFilter(query: any, f: SaPayrollFilter, today: string): any {
  let q = query
  // Future periods are hidden by default. Null-tolerant on purpose: a DMC with
  // no payroll period attached is a data problem an admin must be able to SEE,
  // so a plain `.lte()` (which drops NULLs) would hide the one row that most
  // needs attention.
  if (!f.includeFuture) q = q.or(`period_start.lte.${today},period_start.is.null`)
  if (f.q) q = applySaPayrollSearch(q, f.q)
  if (f.periodId) q = q.eq('payroll_period_id', f.periodId)
  if (f.saId) q = q.eq('sa_id', f.saId)
  if (f.reviewerId) q = q.eq('reviewer_id', f.reviewerId)
  if (f.from) q = q.gte('period_start', f.from)
  if (f.to) q = q.lte('period_start', f.to)

  if (f.lens === 'current_period') {
    q = q.lte('period_start', today).gte('period_end', today)
  } else if (f.lens === 'overdue') {
    // Never submitted AND the period's DMC submission date has already passed.
    // Not keyed on queue_status: a sent-back DMC also has submitted_at NULL, so
    // this catches "nobody is going to submit this" regardless of section.
    q = q.is('submitted_at', null).lt('period_deadline', today)
  } else if (f.lens === 'has_hours') {
    q = q.gt('total_hours', 0)
  } else if (f.lens === 'submitted_early') {
    // PHT date of submitted_at before the period's last day. PostgREST cannot compare two columns, so the view carries it
    // (20261107120000); isSubmittedEarly below is its TS twin. Applies to every caller of this filter, bulk Approve's selection included.
    q = q.eq('submitted_early', true)
  }
  return q
}

/** Apply the ORDER BY. Always appends `id` as a unique tiebreak — each page is
 *  its own LIMIT/OFFSET query, and a non-unique sort column (period_start ties
 *  across every SA in a period) otherwise makes pages overlap: some rows come
 *  back twice, others never, with a total that still looks right. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function applySaPayrollSort(query: any, sort: { key: string; dir: 'asc' | 'desc' } | null): any {
  const s = sort && SA_PAYROLL_SORT_COLUMNS.has(sort.key) ? sort : DEFAULT_SORT
  return query
    .order(s.key, { ascending: s.dir === 'asc', nullsFirst: false })
    .order('id', { ascending: true })
}

/** Hours are only written by submitPayrollForApproval, so an unsubmitted draft
 *  reads 0.00 for every bucket. Rendering that as "0" claims the SA worked zero
 *  hours; it actually means "not computed yet". */
export function isHoursPending(row: { submitted_at: string | null }): boolean {
  return row.submitted_at === null
}

/** 59 → "59", 12.5 → "12.5", 0 → "0". Trailing `.00` from the numeric column is
 *  noise in a dense table. */
export function formatHours(value: number | null | undefined): string {
  const n = Number(value ?? 0)
  if (!Number.isFinite(n)) return '—'
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100)
}

/**
 * True when the SA submitted BEFORE the payroll period ended, so duties after the
 * submit date may be missing from the hours. Compares the PHT calendar date of
 * `submitted_at` (never an ISO slice: 16:00Z on the 14th is already the 15th in
 * Manila) with `period_end`. Either side missing is not early.
 */
export function isSubmittedEarly(row: { submitted_at: string | null; period_end: string | null }): boolean {
  if (!row.submitted_at || !row.period_end) return false
  return phtDateOf(row.submitted_at) < row.period_end
}
