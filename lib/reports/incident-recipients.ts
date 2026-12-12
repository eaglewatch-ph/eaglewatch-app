// Recipient assembly for Critical Incident emails.
//
// v2: auto-group API — callers pass an `autoGroups` array describing each
// resolved group (sa_ops, client_recipients, client_cc, client_bcc,
// detachment_email) with its include flag and channel. The helper folds
// them in priority order and deduplicates across To / CC / BCC. client_cc
// and client_bcc have their channel fixed (see FIXED_CHANNEL below), not
// user-chosen.
//
// Pure + side-effect-free so every send path produces an identical
// recipient set and it stays unit-testable.

/** Default standing ops mailbox (kept for reference; v2 callers pass it via autoGroups). */
export const ALWAYS_NOTIFY_EMAIL = 'eaglewatch9002@eaglewatch.ph'

/** Split a free-text recipient field on commas / semicolons / newlines. */
export function parseEmailList(raw: string | null | undefined): string[] {
  return (raw ?? '')
    .split(/[,;\n]+/)
    .map((e) => e.trim())
    .filter(Boolean)
}

export interface IncidentRecipients {
  /** Direct recipients — manual To list + auto-recipients, de-duplicated. */
  to: string[]
  /** CC recipients — manual CC list minus anything already in `to`. */
  cc: string[]
  /** BCC recipients — manual BCC list minus anything already in `to` or `cc`. */
  bcc: string[]
}

// ---------------------------------------------------------------------------
// v2 types
// ---------------------------------------------------------------------------

export type AutoGroupKey =
  | 'detachment_email'
  | 'client_recipients'
  | 'sa_ops'
  | 'client_cc'
  | 'client_bcc'
export type RecipientChannel = 'to' | 'cc' | 'bcc'

/** Auto-groups with a "fix this address" deep-link. sa_ops is excluded — it's a Settings field, not a client/site one. */
export type FixLinkKey = Exclude<AutoGroupKey, 'sa_ops'>

export interface AutoRecipientGroup {
  key: AutoGroupKey
  emails: (string | null | undefined)[]
  include: boolean
  channel: RecipientChannel
}

export interface GroupPref { include: boolean; channel: RecipientChannel }
export type RecipientPrefs = Record<AutoGroupKey, GroupPref>

// Enumeration of all group keys (for prefs normalization/iteration) — NOT the fold order; see FOLD_ORDER below.
export const AUTO_GROUP_KEYS: AutoGroupKey[] = [
  'detachment_email', 'client_recipients', 'sa_ops', 'client_cc', 'client_bcc',
]
export const DEFAULT_GROUP_PREF: GroupPref = { include: true, channel: 'to' }

/** Presentation order for recipient-group rows in the send UIs. Distinct from AUTO_GROUP_KEYS (enumeration) and FOLD_ORDER (channel folding). */
export const GROUP_DISPLAY_ORDER: AutoGroupKey[] = [
  'sa_ops', 'client_recipients', 'client_cc', 'client_bcc', 'detachment_email',
]

/**
 * Groups whose channel is a property of the group itself, not a user choice.
 *
 * A client's standing BCC list is BCC *by definition* — those addresses are
 * hidden from the other recipients deliberately. If a stored pref, a
 * hand-edited hidden form field, or a future refactor could route that list
 * into To or CC, it would expose addresses the client concealed, with no
 * error and no audit signal. Consulted by the fold, the assembler, and the
 * prefs normalizer so the unsafe state is unrepresentable rather than merely
 * discouraged. Do NOT "simplify" this away into a default.
 */
export const FIXED_CHANNEL: Partial<Record<AutoGroupKey, RecipientChannel>> = {
  client_cc: 'cc',
  client_bcc: 'bcc',
}

/** Fold order of auto-groups into their channels (manual entries always come first). */
const FOLD_ORDER: AutoGroupKey[] = [
  'sa_ops', 'client_recipients', 'client_cc', 'client_bcc', 'detachment_email',
]

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Lenient, format-only check for the AUTO addresses we inject. Manual entries are NOT filtered. */
export function isLikelyValidEmail(email: string | null | undefined): boolean {
  if (!email) return false
  if (/\s/.test(email)) return false
  const parts = email.split('@')
  if (parts.length !== 2) return false
  const [local, domain] = parts
  if (!local) return false
  if (!domain || domain.startsWith('.') || domain.endsWith('.')) return false
  if (!domain.includes('.')) return false
  return true
}

/** Case-insensitive dedup, first spelling wins. */
function dedupe(emails: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const e of emails) {
    const k = e.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(e)
  }
  return out
}

// ---------------------------------------------------------------------------
// Prefs normalizer
// ---------------------------------------------------------------------------

export function normalizeRecipientPrefs(raw: unknown): RecipientPrefs {
  const obj = (raw && typeof raw === 'object') ? (raw as Record<string, unknown>) : {}
  const norm = (key: AutoGroupKey, v: unknown): GroupPref => {
    const o = (v && typeof v === 'object') ? (v as Record<string, unknown>) : {}
    // FIXED_CHANNEL wins over anything persisted — a stored pref must not be
    // able to reroute a blind-copy list into a visible channel.
    const channel: RecipientChannel = FIXED_CHANNEL[key] ?? (o.channel === 'cc' ? 'cc' : 'to')
    const include = 'include' in o ? Boolean(o.include) : true
    return { include, channel }
  }
  return {
    detachment_email: norm('detachment_email', obj.detachment_email),
    client_recipients: norm('client_recipients', obj.client_recipients),
    sa_ops: norm('sa_ops', obj.sa_ops),
    client_cc: norm('client_cc', obj.client_cc),
    client_bcc: norm('client_bcc', obj.client_bcc),
  }
}

// ---------------------------------------------------------------------------
// v2 buildIncidentRecipients
// ---------------------------------------------------------------------------

/**
 * Build the final {to, cc, bcc} recipient sets for an incident email.
 *
 * - Manual To/CC/BCC come first.
 * - Auto-groups are folded in FOLD_ORDER (sa_ops → client_recipients →
 *   client_cc → client_bcc → detachment_email). Groups listed in
 *   FIXED_CHANNEL ignore their caller-supplied channel.
 *   Invalid auto-addresses (fail isLikelyValidEmail) are silently dropped.
 * - De-duplication is case-insensitive; first-seen spelling is preserved.
 * - To wins over CC; To and CC win over BCC.
 */
export function buildIncidentRecipients(opts: {
  toRaw?: string | null
  ccRaw?: string | null
  bccRaw?: string | null
  autoGroups?: AutoRecipientGroup[]
}): IncidentRecipients {
  const manualTo = parseEmailList(opts.toRaw)
  const manualCc = parseEmailList(opts.ccRaw)
  const manualBcc = parseEmailList(opts.bccRaw)
  const groups = opts.autoGroups ?? []

  const toGroup: string[] = []
  const ccGroup: string[] = []
  const bccGroup: string[] = []
  for (const key of FOLD_ORDER) {
    const grp = groups.find((x) => x.key === key)
    if (!grp || !grp.include) continue
    const valid = grp.emails.filter((e): e is string => isLikelyValidEmail(e))
    // FIXED_CHANNEL wins over whatever the caller passed — see its docstring.
    const channel = FIXED_CHANNEL[key] ?? grp.channel
    if (channel === 'bcc') bccGroup.push(...valid)
    else if (channel === 'cc') ccGroup.push(...valid)
    else toGroup.push(...valid)
  }

  const to = dedupe([...manualTo, ...toGroup])
  const toSet = new Set(to.map((e) => e.toLowerCase()))
  const cc = dedupe([...manualCc, ...ccGroup]).filter((e) => !toSet.has(e.toLowerCase()))
  const ccSet = new Set(cc.map((e) => e.toLowerCase()))
  const bcc = dedupe([...manualBcc, ...bccGroup])
    .filter((e) => !toSet.has(e.toLowerCase()) && !ccSet.has(e.toLowerCase()))

  return { to, cc, bcc }
}

// ---------------------------------------------------------------------------
// assembleIncidentRecipients — canonical CI auto-group assembly
// ---------------------------------------------------------------------------

/**
 * Did any client contact actually land on this email?
 *
 * Not the same question as "is the client_recipients group on": the group can be
 * enabled with no addresses on file, an address can be dropped as invalid, or a
 * client address can already appear in the manual To. Only the final recipient
 * sets settle it — so this compares the resolved client addresses against them.
 *
 * BCC counts too. The auto-fold can only route a group to To or CC, but a sender
 * can type a client contact into the BCC box by hand — they receive the email
 * either way, and are equally unable to open the authed report page.
 *
 * Drives the public share link: client contacts have no app accounts, so an email
 * carrying one of their addresses needs a link they can actually open.
 */
export function hasClientAudience(
  clientEmails: string[],
  to: string[],
  cc: string[],
  bcc: string[] = [],
): boolean {
  if (clientEmails.length === 0) return false
  const audience = new Set([...to, ...cc, ...bcc].map((e) => e.toLowerCase()))
  return clientEmails.some((e) => audience.has(e.toLowerCase()))
}

/** One canonical assembly of the three CI auto groups → folded recipients.
 *  Shared by the real send path (dispatchIncidentEmail) and the Settings test
 *  send so the two can never drift. Pure: caller resolves client/detachment/
 *  submitter emails first. Also returns the resolved per-group prefs
 *  (`groupPrefs`) so callers can audit-log them without re-deriving. */
export function assembleIncidentRecipients(opts: {
  submitterEmail?: string | null
  alwaysToEmails: string[]
  clientEmails: string[]
  /** Client-level standing CC list. Applies even when a site overrides
   *  clientEmails — these are client-wide policy addresses. */
  clientCcEmails?: string[]
  /** Client-level standing BCC list. Same independence as clientCcEmails. */
  clientBccEmails?: string[]
  detachmentEmail?: string | null
  toRaw?: string | null
  ccRaw?: string | null
  bccRaw?: string | null
  groups?: Partial<Record<AutoGroupKey, { include?: boolean; channel?: RecipientChannel }>>
}): IncidentRecipients & { groupPrefs: Record<AutoGroupKey, GroupPref> } {
  const pref = (k: AutoGroupKey): GroupPref => ({
    include: opts.groups?.[k]?.include ?? true,
    // FIXED_CHANNEL wins over the caller's channel — see its docstring.
    channel: FIXED_CHANNEL[k] ?? (opts.groups?.[k]?.channel ?? 'to'),
  })
  // Each group's prefs come from one pref(k) call, so autoGroups and
  // groupPrefs start equal — but the spread below copies primitives, not
  // references. client_cc/client_bcc get a second, independent guard: the
  // fold re-derives FIXED_CHANNEL[key] by key, so their channel holds even
  // if this object were corrupted. That redundancy doesn't cover `include`,
  // nor the other three groups — they rely on the spread staying last.
  const groupPrefs: Record<AutoGroupKey, GroupPref> = {
    sa_ops: pref('sa_ops'),
    client_recipients: pref('client_recipients'),
    client_cc: pref('client_cc'),
    client_bcc: pref('client_bcc'),
    detachment_email: pref('detachment_email'),
  }
  const autoGroups: AutoRecipientGroup[] = [
    { key: 'sa_ops', emails: [opts.submitterEmail, ...opts.alwaysToEmails], ...groupPrefs.sa_ops },
    { key: 'client_recipients', emails: opts.clientEmails, ...groupPrefs.client_recipients },
    { key: 'client_cc', emails: opts.clientCcEmails ?? [], ...groupPrefs.client_cc },
    { key: 'client_bcc', emails: opts.clientBccEmails ?? [], ...groupPrefs.client_bcc },
    { key: 'detachment_email', emails: [opts.detachmentEmail], ...groupPrefs.detachment_email },
  ]
  return { ...buildIncidentRecipients({ toRaw: opts.toRaw, ccRaw: opts.ccRaw, bccRaw: opts.bccRaw, autoGroups }), groupPrefs }
}
