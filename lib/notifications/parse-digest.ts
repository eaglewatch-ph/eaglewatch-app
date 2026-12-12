// lib/notifications/parse-digest.ts
// Pure parser for the document-expiry digest body (built by
// lib/employees/document-digest.ts). Turns the plain-text body — detachment
// group headers `— Site —`, document lines `Name — Doc — timing`, and an
// optional `…and N more documents` tail — into structured items so the in-app
// inbox can render a proper card instead of a clamped run-on string. No I/O.

export type DigestItem =
  | { kind: 'header'; site: string }
  | { kind: 'doc'; name: string; doc: string; timing: string; expired: boolean }
  | { kind: 'more'; text: string }
  /** A one-line standing summary above the rows (e.g. the 201 backlog digest's
   *  "627 expired — up 104 in the last 30 days"). Its own kind because the
   *  fallback below turns ANY unrecognised line into a document row: a summary
   *  sentence would otherwise surface as a guard named after the whole
   *  sentence. `direction` drives the colour so the renderer never has to
   *  re-parse the prose. */
  | { kind: 'trend'; text: string; direction: 'up' | 'down' | 'flat' }
  /** The 201 backlog digest's "Licences: N expired — see the Licences list" line. Its own kind for the same reason as `trend` (it contains
   *  " — ", so it would parse as a guard row) and because the renderers treat it specially: the supervisor inbox links it to the Licences
   *  list as a sibling of the row link, the email links it by absolute URL, the admin inbox shows it as plain text. `countDigestDocs`
   *  ignores it. */
  | { kind: 'licences'; count: number; text: string }

const HEADER_RE = /^—\s*(.+?)\s*—$/
/** `Trend: <text>` — a literal prefix rather than a glyph, so the line still
 *  reads correctly in the plain-text/email renderer, which knows nothing about
 *  item kinds. A colon can't appear in the `Name — doc — timing` shape, so
 *  there is no collision with a real guard row. */
const TREND_RE = /^Trend:\s*(.+)$/
/** `Licences: <n> expired …` — built by lib/doc201/backlog-digest.ts. A guard row never starts with "Licences:" followed by a count. */
const LICENCES_RE = /^Licences: (\d+) expired\b/
const SEP = ' — '

/** Where the licence count line leads: the Licences list, expired, pending-review rows hidden (the exact population that was counted).
 *  No `det`: the backlog digest also reaches covering supervisors, and a detachment filter they do not own is denied; without it each reader
 *  sees their own permanent detachments. */
export const LICENCE_COUNT_HREF = '/dashboard/supervisors-portal/expiring-files?tab=licences&window=expired&pending=0'

/** True for the digest's licence count line (the email renderer links exactly these). */
export function isLicenceCountLine(line: string): boolean {
  return LICENCES_RE.test(line.trim())
}

/**
 * Kinds whose body is a grouped digest and should render as a structured card
 * rather than a 2-line clamp. Lives here rather than inline in each inbox
 * because both the admin and supervisor inboxes gate on it and had already
 * drifted apart (the admin list carried movement.ao_training_gap_digest, the
 * supervisor list did not).
 */
export const DIGEST_KINDS = new Set<string>([
  'document.expiry_digest',
  'movement.ao_training_gap_digest',
  'guard.fatigue_alert',
  'guard.fatigue_digest',
  'doc201.expired_backlog_digest',
])

/** Does this notification kind render as a structured digest card? */
export function isDigestKind(kind: string | null | undefined): boolean {
  return !!kind && DIGEST_KINDS.has(kind)
}

/** What the digest's rows ARE, for the "Show all N …" toggle. The card was
 *  written for documents and hard-coded that word; a fatigue digest listing
 *  people would otherwise offer to "Show all 12 documents". */
const GUARD_ROW_KINDS = new Set<string>([
  'guard.fatigue_alert',
  'guard.fatigue_digest',
  // One line per guard, their documents summarised on it — see
  // lib/doc201/backlog-digest.ts.
  'doc201.expired_backlog_digest',
])

export function digestNoun(kind: string | null | undefined): string {
  return kind && GUARD_ROW_KINDS.has(kind) ? 'guards' : 'documents'
}

/** Parse a digest body string into ordered items. Unrecognised lines degrade to
 *  a doc with just a name so nothing is silently dropped. */
export function parseDigestBody(body: string): DigestItem[] {
  const items: DigestItem[] = []
  for (const raw of body.split('\n')) {
    const line = raw.trim()
    if (line === '') continue

    if (line.startsWith('…and ') || line.startsWith('...and ')) {
      items.push({ kind: 'more', text: line.replace(/^\.\.\.and /, '…and ') })
      continue
    }

    const header = line.match(HEADER_RE)
    if (header) {
      items.push({ kind: 'header', site: header[1] })
      continue
    }

    // BEFORE the document split below — a trend line legitimately contains the
    // " — " separator, so leaving it to fall through would render it as a row.
    const trend = line.match(TREND_RE)
    if (trend) {
      const text = trend[1]
      const direction = /\bup\b/i.test(text) ? 'up' : /\bdown\b/i.test(text) ? 'down' : 'flat'
      items.push({ kind: 'trend', text, direction })
      continue
    }

    // BEFORE the document split, like the trend line: it contains " — ".
    const licences = line.match(LICENCES_RE)
    if (licences) {
      items.push({ kind: 'licences', count: Number(licences[1]), text: line })
      continue
    }

    // Document line: `Name — Doc label — timing`. Name/label never contain the
    // " — " separator in practice, but if they somehow do, keep the first
    // segment as the name and the last as the timing, joining the middle as doc.
    const parts = line.split(SEP)
    if (parts.length >= 3) {
      const name = parts[0]
      const timing = parts[parts.length - 1]
      const doc = parts.slice(1, -1).join(SEP)
      // The daily digest says plain "expired"; the weekly 201 backlog digest
      // says how long ("142 days overdue" / "2y 6m overdue"). Both are the
      // same red state — testing only for the bare word rendered every row of
      // the backlog digest as if it were merely expiring.
      const t = timing.toLowerCase()
      items.push({ kind: 'doc', name, doc, timing, expired: t === 'expired' || t.endsWith('overdue') })
    } else {
      // Fallback for an unexpected shape — surface the whole line as the name.
      items.push({ kind: 'doc', name: line, doc: '', timing: '', expired: false })
    }
  }
  return items
}

/** Count of parsed document rows (ignores headers / the overflow tail). */
export function countDigestDocs(items: DigestItem[]): number {
  return items.filter((i) => i.kind === 'doc').length
}
