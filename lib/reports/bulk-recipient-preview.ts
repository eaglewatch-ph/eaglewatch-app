// Bulk Critical Incident send preview — "who exactly is going to receive these
// emails?", resolved before the send rather than discovered in the audit log
// after it.
//
// A bulk send is N separate emails, one per incident, each folded against its
// OWN client / site / reporting-SA addresses. So there is no single recipient
// list to show. Instead the server groups the selection into *variants* — the
// distinct resolved address sets — and this module folds each variant through
// the same `buildIncidentRecipients` the real send uses, then unions the
// results with a per-address incident count.
//
// Folding per variant (rather than unioning the raw groups and folding once)
// is what keeps the preview honest: To-wins-over-CC-wins-over-BCC is a
// per-email precedence rule, so an address can legitimately be a To recipient
// on one incident and a CC on another. Union-then-fold would collapse that
// into one arbitrary answer.
//
// Pure + side-effect-free, so the preview and the send can't drift.

import {
  buildIncidentRecipients,
  type AutoGroupKey,
  type RecipientPrefs,
} from './incident-recipients'

/**
 * One distinct resolved address set among a bulk selection, plus how many of
 * the selected incidents share it. Incidents filed on the same detachment by
 * the same SA collapse into a single variant — the common case, and what keeps
 * the payload small for a 200-incident selection.
 */
export interface BulkRecipientVariant {
  /** How many selected incidents resolve to exactly this address set. */
  count: number
  /** Sites covered by this variant (deduped, server-capped at 6). */
  detachments: { id: string; name: string }[]
  /** Total distinct sites in the variant — may exceed detachments.length (the cap). */
  siteCount: number
  /** Clients behind this variant (deduped, server-capped) — for fix links. */
  clientIds: string[]
  /** Valid, resolved addresses per auto-group. Invalid ones are reported separately. */
  groups: Record<AutoGroupKey, string[]>
}

/** An address on the preview, with the number of selected incidents that reach it. */
export interface PreviewAddress {
  email: string
  incidents: number
}

/** Server payload behind the bulk send dialog's recipient preview. */
export interface BulkRecipientPreviewData {
  /** Incidents the lookup actually resolved (excludes any deleted mid-selection). */
  totalChecked: number
  variants: BulkRecipientVariant[]
  /** Addresses on file but dropped by the send's format check, with their
   *  incident counts and (first) owning record for the fix link. */
  invalid: { key: AutoGroupKey; email: string; count: number; clientId?: string | null; detachmentId?: string | null }[]
  /** Hard-bounce / complaint warnings for any address on the preview. */
  bounced: { email: string; occurredAt: string; reason: string | null }[]
  /** True when the bounce lookup errored — `bounced` is empty (could not check) or incomplete (the
   *  "did a later delivery clear it?" check failed, so known bounces still warn). */
  bounceCheckFailed?: boolean
}

/** Case-insensitive tally; first-seen spelling wins, matching the send's dedupe. */
function tally(): {
  add: (emails: string[], weight: number) => void
  result: () => PreviewAddress[]
} {
  const counts = new Map<string, { email: string; incidents: number }>()
  return {
    add(emails, weight) {
      for (const e of emails) {
        const k = e.toLowerCase()
        const hit = counts.get(k)
        if (hit) hit.incidents += weight
        else counts.set(k, { email: e, incidents: weight })
      }
    },
    result() {
      return [...counts.values()].sort(
        (a, b) => b.incidents - a.incidents || a.email.localeCompare(b.email),
      )
    },
  }
}

/**
 * Every address a single auto-group contributes across the whole selection,
 * with the number of incidents each one covers. Ignores the include/channel
 * prefs — this is "what is on file for this group", which is what the row's
 * checkbox is deciding about.
 */
export function groupAddresses(
  variants: BulkRecipientVariant[],
  key: AutoGroupKey,
): PreviewAddress[] {
  const t = tally()
  for (const v of variants) t.add(v.groups[key] ?? [], v.count)
  return t.result()
}

/**
 * How many of the selected incidents actually have an address on file for a
 * group. Zero means the group's checkbox affects nobody in this selection.
 */
export function incidentsWithGroup(
  variants: BulkRecipientVariant[],
  key: AutoGroupKey,
): number {
  return variants.reduce((n, v) => n + ((v.groups[key] ?? []).length > 0 ? v.count : 0), 0)
}

export interface BulkFoldPreview {
  to: PreviewAddress[]
  cc: PreviewAddress[]
  bcc: PreviewAddress[]
  /** Incidents covered by the fold (sum of variant counts). */
  totalIncidents: number
  /**
   * Incidents whose final To list comes out empty. `dispatchIncidentEmail`'s
   * EMPTY-TO GUARD aborts those sends, so they are counted here and surfaced
   * before the send instead of appearing as a "skipped" number in the toast.
   */
  skipped: number
}

/**
 * Fold the whole selection into the union of who receives what, using the
 * live dialog state (manual To/CC/BCC text + the auto-group toggles).
 */
export function foldBulkPreview(opts: {
  variants: BulkRecipientVariant[]
  prefs: RecipientPrefs
  toRaw?: string | null
  ccRaw?: string | null
  bccRaw?: string | null
}): BulkFoldPreview {
  const to = tally()
  const cc = tally()
  const bcc = tally()
  let totalIncidents = 0
  let skipped = 0

  for (const v of opts.variants) {
    const folded = buildIncidentRecipients({
      toRaw: opts.toRaw,
      ccRaw: opts.ccRaw,
      bccRaw: opts.bccRaw,
      autoGroups: (Object.keys(v.groups) as AutoGroupKey[]).map((key) => ({
        key,
        emails: v.groups[key] ?? [],
        include: opts.prefs[key].include,
        channel: opts.prefs[key].channel,
      })),
    })
    totalIncidents += v.count
    if (folded.to.length === 0) skipped += v.count
    to.add(folded.to, v.count)
    cc.add(folded.cc, v.count)
    bcc.add(folded.bcc, v.count)
  }

  return { to: to.result(), cc: cc.result(), bcc: bcc.result(), totalIncidents, skipped }
}

/** Which sites is this address coming from? Per-address union of the sites of
 *  every variant whose group carries it (key = lowercased address). `truncated`
 *  when any contributing variant has more sites than its capped name list. */
export function addressSites(
  variants: BulkRecipientVariant[],
  key: AutoGroupKey,
): Map<string, { sites: string[]; truncated: boolean }> {
  const out = new Map<string, { sites: string[]; truncated: boolean }>()
  // Dedup by detachment id, not display name — production has confirmed
  // duplicate-named detachments, so two distinct sites sharing a name must
  // both appear (or a real site silently vanishes from the tooltip while
  // siteCount, which is id-tracked, still counts it with no "+N more" cue).
  const seenIds = new Map<string, Set<string>>()
  for (const v of variants) {
    for (const e of v.groups[key] ?? []) {
      const k = e.toLowerCase()
      const hit = out.get(k) ?? { sites: [], truncated: false }
      const ids = seenIds.get(k) ?? new Set<string>()
      for (const d of v.detachments) {
        if (ids.has(d.id)) continue
        ids.add(d.id)
        hit.sites.push(d.name)
      }
      seenIds.set(k, ids)
      if (v.siteCount > v.detachments.length) hit.truncated = true
      out.set(k, hit)
    }
  }
  return out
}

/** The record an admin would edit to fix a given on-file address: the owning
 *  client for the three client-side groups, the detachment for its own email,
 *  nothing for sa_ops (a Settings field) or an address not in the preview.
 *  Returns a descriptor, not a URL — the component owns routing. */
export function ownerLinkForAddress(
  variants: BulkRecipientVariant[],
  email: string,
): { kind: 'client' | 'detachment'; id: string } | null {
  const needle = email.toLowerCase()
  const has = (list: string[]) => list.some((e) => e.toLowerCase() === needle)
  for (const v of variants) {
    if (has(v.groups.client_recipients) || has(v.groups.client_cc) || has(v.groups.client_bcc)) {
      if (v.clientIds[0]) return { kind: 'client', id: v.clientIds[0] }
      // No owning client on THIS variant (e.g. an orphan site) — the address
      // came from the site's own client_email_recipients list, so the site
      // is the right edit target. Must resolve within the same variant: an
      // unrelated later variant reusing this address as its detachment_email
      // would otherwise win and point the admin at the wrong site's record.
      if (v.detachments[0]) return { kind: 'detachment', id: v.detachments[0].id }
    }
    if (has(v.groups.detachment_email) && v.detachments[0]) {
      return { kind: 'detachment', id: v.detachments[0].id }
    }
  }
  return null
}
