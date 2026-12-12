// status-history-format.ts
//
// Pure phrasing for the Status History strip on the movement detail page.
// Keys the special ack↔flag wording on the raw review_status values; all other
// transitions use the generic "{ToLabel} by {Name}" form. Status LABELS are
// resolved by the caller (from queue-page tokens) and passed in as `toLabel`.

const ROLE_LABELS: Record<string, string> = {
  admin: 'Admin',
  supervisor: 'Supervisor',
  cron: 'System',
}

export function roleLabel(role: string | null | undefined): string | null {
  if (!role) return null
  return ROLE_LABELS[role] ?? null
}

export type TransitionLineInput = {
  fromStatus: string | null
  toStatus: string
  /** Human label for toStatus (e.g. STATUS_LABELS[toStatus]). */
  toLabel: string
  actorName: string | null
  actorRole: string | null
  reason: string | null
}

export type TransitionLine = { text: string; roleLabel: string | null }

function withReason(base: string, reason: string | null): string {
  const r = reason?.trim()
  return r ? `${base} — “${r}”` : base
}

export function formatTransitionLine(input: TransitionLineInput): TransitionLine {
  const { fromStatus, toStatus, toLabel, actorRole, reason } = input
  const name = input.actorName?.trim() || 'System'

  let text: string
  if (fromStatus === 'acknowledged' && toStatus === 'flagged') {
    text = withReason(`Flagged by ${name}`, reason)
  } else if (fromStatus === 'flagged' && toStatus === 'acknowledged') {
    text = `Re-acknowledged by ${name}`
  } else if (fromStatus == null) {
    // A filing row carries a reason only for a licence override filed with the record.
    text = withReason(`Filed as ${toLabel} by ${name}`, reason)
  } else {
    text = withReason(`${toLabel} by ${name}`, reason)
  }
  return { text, roleLabel: roleLabel(actorRole) }
}

// ── Flat-text rendering for non-DOM surfaces (CSV cells, PDF/print lines) ──────
//
// The on-screen strip (MovementStatusHistory) renders the role as a separate
// pill and the timestamp on its own line. CSV cells and the print sheet need
// the whole transition collapsed to one string: timestamp, the phrasing above,
// and an inline "[Role]" tag. The caller pre-formats the timestamp text (so it
// can pick the right timezone/format for its surface — UTC-ish for CSV parity
// with the sibling columns, PHT for the print sheet); this stays pure and
// format-agnostic.

export type TransitionExportInput = TransitionLineInput & {
  /** Pre-formatted occurrence timestamp (caller owns the tz/format choice). */
  occurredAtText: string
}

/** One transition as a single flat line: "{ts} — {phrasing} [Role]". */
export function formatTransitionForExport(input: TransitionExportInput): string {
  const { text, roleLabel } = formatTransitionLine(input)
  const rolePart = roleLabel ? ` [${roleLabel}]` : ''
  const ts = input.occurredAtText.trim()
  return ts ? `${ts} — ${text}${rolePart}` : `${text}${rolePart}`
}

/** The full timeline (chronological order is the caller's job) joined for one cell. */
export function joinTransitionsForExport(inputs: TransitionExportInput[]): string {
  return inputs.map(formatTransitionForExport).join(' | ')
}
