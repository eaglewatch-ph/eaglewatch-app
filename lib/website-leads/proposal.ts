// lib/website-leads/proposal.ts
// Pure helpers for the PR6d-2 proposal PDF + email feature.
// No IO, no Next.js or Supabase imports — safe to import from any context
// (server actions, client components, PDFs, tests).

// ---------------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------------

export type ProposalPricing = {
  ratePerGuard: number
  guards: number
  monthlyTotal: number
  annualTotal: number
}

/**
 * Compute the pricing block for a proposal.
 *
 * Returns `null` when:
 * - `ratePerGuard` is null/undefined, non-finite, or <= 0
 * - the resulting `guards` count (after rounding + clamp) is <= 0
 *   (a quotation for zero guards is meaningless)
 *
 * Guard counts are rounded the same way as the first manhours line on Add Detachment:
 * Math.round + Math.max(0, …) for guards.
 * Monthly and annual totals are rounded to 2 decimal places to avoid
 * float drift (e.g. `Math.round(x * 100) / 100`).
 */
export function computeProposalPricing(input: {
  ratePerGuard: number | null | undefined
  guards: number | null | undefined
}): ProposalPricing | null {
  const { ratePerGuard, guards } = input

  // Validate rate
  if (ratePerGuard == null || !Number.isFinite(ratePerGuard) || ratePerGuard <= 0) {
    return null
  }

  // Validate guards
  if (guards == null || !Number.isFinite(guards)) {
    return null
  }

  const normalizedGuards = Math.max(0, Math.round(guards))
  if (normalizedGuards <= 0) {
    return null
  }

  const normalizedRate = Math.round(ratePerGuard * 100) / 100
  const monthlyTotal = Math.round(normalizedRate * normalizedGuards * 100) / 100
  const annualTotal = Math.round(monthlyTotal * 12 * 100) / 100

  return {
    ratePerGuard: normalizedRate,
    guards: normalizedGuards,
    monthlyTotal,
    annualTotal,
  }
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/**
 * Format a number as Philippine Peso with thousands grouping and 2 decimal
 * places. Mirrors the Intl pattern in `lib/promotion-order/format.ts:formatAllowance`.
 *
 * Note: the exact currency marker (₱ vs PHP) depends on Node's ICU data.
 * Callers that must display the ₱ glyph should use it directly in the UI
 * rather than stripping it from this output.
 */
export function formatPeso(n: number): string {
  return new Intl.NumberFormat('en-PH', {
    style: 'currency',
    currency: 'PHP',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(n)
}

// ---------------------------------------------------------------------------
// Query-param parsers
// ---------------------------------------------------------------------------

/**
 * Parse a `?rate=` query value to a positive number.
 * Strips a *leading* ₱ or P (currency prefix only at the start), then
 * removes commas and surrounding whitespace.
 * Returns `null` if the result is not a finite number > 0.
 */
export function parseRateParam(raw: string | null | undefined): number | null {
  if (raw == null) return null
  // Strip a leading ₱/P currency prefix, then commas and whitespace
  const cleaned = raw.trim().replace(/^[₱P]\s*/i, '').replace(/[,\s]/g, '')
  if (cleaned === '') return null
  const n = Number(cleaned)
  if (!Number.isFinite(n) || n <= 0) return null
  return n
}

/**
 * Parse a `?guards=` query value to a non-negative integer.
 * If `raw` is missing or invalid, falls back to `fallback` (the inquiry's
 * `num_guards`). Round + clamp >= 0.
 * Returns `null` only when neither raw nor fallback yields a usable value.
 */
export function parseGuardsParam(
  raw: string | null | undefined,
  fallback: number | null | undefined,
): number | null {
  if (raw != null && raw !== '') {
    const n = Number(raw)
    if (Number.isFinite(n)) {
      return Math.max(0, Math.round(n))
    }
  }
  if (fallback != null && Number.isFinite(fallback)) {
    return Math.max(0, Math.round(fallback))
  }
  return null
}

// ---------------------------------------------------------------------------
// Proposal-sent breadcrumb (§4 analytics contract)
// ---------------------------------------------------------------------------

/**
 * Returns a NEW meta object with `proposal_sent_at` set to `at`.
 *
 * **Overwrite semantics** (NOT idempotent): re-sending a proposal
 * updates the timestamp to the latest send. This differs from
 * `markInquiryConverted` which is a no-op on re-stamp. The distinction
 * is deliberate — proposals can be re-sent; conversions cannot be
 * undone.
 *
 * All other meta keys are preserved.
 */
export function stampProposalSent(
  meta: Record<string, unknown> | null | undefined,
  at: string,
): Record<string, unknown> {
  return { ...(meta ?? {}), proposal_sent_at: at }
}

/**
 * Returns the stored `proposal_sent_at` ISO string, or `null` if absent
 * or not a string (type guard included).
 */
export function proposalSentAt(
  meta: Record<string, unknown> | null | undefined,
): string | null {
  const m = meta ?? {}
  const value = (m as { proposal_sent_at?: unknown }).proposal_sent_at
  return typeof value === 'string' ? value : null
}

// ---------------------------------------------------------------------------
// Slug helpers
// ---------------------------------------------------------------------------

/**
 * Convert a company name to a safe, lowercase ASCII slug for use in PDF
 * filenames. Non-alphanumeric runs become '-', the result is trimmed of
 * leading/trailing dashes, capped at 80 chars (trailing dashes re-cleaned
 * after the slice), and falls back to 'proposal' for blank/null input.
 *
 * Used by both the proposal-pdf route handler (date-suffixed filename) and
 * the emailProposal action (attachment filename).
 */
export function slugifyCompany(name: string | null | undefined): string {
  return (
    (name ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 80)
      .replace(/-$/, '') || 'proposal'
  )
}
