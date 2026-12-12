// lib/monitoring/scrub-log.ts
//
// Server console.error lines go to Sentry Logs (sentry.server.config.ts /
// sentry.edge.config.ts). Pattern scrubbing alone is a deny-list: it cannot see
// free-text personal data (a Postgres `Key (full_name)=(Juan Dela Cruz) already
// exists`, a provider error body, a `${name}` interpolation). So beforeSendLog
// works the other way round: keep only known-safe attributes, build the message
// from the code-authored template, derive a few safe `ew.*` attributes from the
// parameters, rate-limit bursts, and pattern-scrub whatever text survives.
// Record ids (UUIDs) are kept — they are what makes a line actionable.
//
// Pure JS (no node: imports): the edge runtime loads this file too.
import type { Log } from '@sentry/nextjs'
import { UUID_RE } from '@/lib/uuid'

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi
// `token=…`, `"password": "…"`, `apikey: …` — whatever the value's length.
const SECRET_PAIR_RE =
  /\b((?:access_|refresh_|share_|api_?)?token|secret|password|passwd|api_?key|apikey|signature|authorization)(["']?\s*[:=]\s*["']?)([^\s"'&,;}]+)/gi
// PH mobile numbers: 09XXXXXXXXX / +639XXXXXXXXX / 639XXXXXXXXX, with optional separators.
const PH_MOBILE_RE = /(?<![\d-])(?:\+?63|0)9\d{2}[\s-]?\d{3}[\s-]?\d{4}(?!\d)/g
// Share tokens (64 hex), API keys, signed-URL signatures: one unbroken run of
// 32+ token characters. A UUID matches the run too, so it is put back untouched.
const LONG_SECRET_RE = /[A-Za-z0-9_-]{32,}/g

export function scrubText(text: string): string {
  return text
    .replace(JWT_RE, '[jwt]')
    .replace(BEARER_RE, (_m, scheme: string) => `${scheme} [redacted]`)
    .replace(SECRET_PAIR_RE, (_m, key: string, sep: string) => `${key}${sep}[redacted]`)
    .replace(EMAIL_RE, '[email]')
    .replace(PH_MOBILE_RE, '[phone]')
    .replace(LONG_SECRET_RE, (run) => (UUID_RE.test(run) ? run : '[secret]'))
}

/** Attribute keys that may leave the server as-is (their string values are still scrubbed). */
export const ALLOWED_ATTRIBUTE_KEYS: readonly string[] = [
  'sentry.origin',
  'sentry.release',
  'sentry.environment',
  'sentry.sdk.name',
  'sentry.sdk.version',
  'sentry.trace.parent_span_id',
  'sentry.message.template',
]

/** Keys read from object console.error parameters; each is emitted as `ew.<key>` when its value is safe. */
export const PARAMETER_KEY_ALLOW_LIST: readonly string[] = [
  'id',
  'incident_id',
  'ci_id',
  'user_id',
  'batch_id',
  'import_id',
  'client_id',
  'group_id',
  'code',
  'status',
  'count',
  'table',
  'kind',
  'attempt',
  // camelCase ids/enums the call sites use; emitted under their original key name.
  'employeeId',
  'moduleId',
  'cycleId',
  'curriculumId',
  'idofId',
  'incidentId',
  'userId',
  'storeId',
  'lessonId',
  'batchId',
  'request_id',
  'surface',
  // Record ids the structured log calls carry (lint:log-args keeps them out of the message).
  'guardId',
  'caseId',
  'noticeId',
  'reportId',
  'movementId',
  'findingId',
  'changeId',
  'blotterNo',
  'candidateId',
  'ciId',
  'completionId',
  'customId',
  'detachmentId',
  'periodId',
  'ddoId',
  'closureId',
  'documentTypeId',
  'enrollmentId',
  'inquiryId',
  'notificationId',
  'ownerId',
  'proposalId',
  'rbtdId',
  'recordId',
  'runId',
  'saId',
  'soundoffId',
  'submissionId',
  'uirId',
  // Code-authored enum / key names: a list key, a cron key, a rule key, a page key, an action name …
  'listKey',
  'switchKey',
  'cronKey',
  'ruleKey',
  'pageKey',
  'action',
  'op',
  'scope',
  'source',
  'section',
  'label',
  'context',
  'dispatcher',
  'type',
  'model',
  'month',
  'shift',
  'read',
  'recipientId',
  // Numbers and dates: caps, counts, chunk offsets, a swept window.
  'cap',
  'limit',
  'maxDays',
  'maxPairs',
  'deferred',
  'droppedPairs',
  'failedCount',
  'recipientCount',
  'threshold',
  'chunkStart',
  'chunkEnd',
  'fromDate',
  'toDate',
]

/** Node process warnings ("(node:6) ExperimentalWarning: …") are runtime noise, not app errors. */
export const NODE_WARNING_RE = /^\(node:\d+\) \w*Warning:/

/** A leading `[tag]` on a log line. */
export const TAG_RE = /^\[[a-z0-9:_-]+\]/i

/** Characters of an untemplated (single-argument) message kept after the tag. */
export const MAX_MESSAGE_CHARS = 160

/** Max logs per `[tag]` (untagged = one bucket) per rolling minute. */
export const TAG_CAP_PER_MINUTE = 20

/** A log with the same message and the same derived string `ew.*` attributes (ids, enums, error code/name) is dropped if one was sent within this window. */
export const DEDUPE_WINDOW_MS = 60_000

const PARAMETER_PREFIX = 'sentry.message.parameter.'
const SAFE_TOKEN_RE = /^[a-z0-9_.:-]{1,40}$/i
const SQLSTATE_RE = /^[0-9A-Z]{5}$/
const PGRST_RE = /^PGRST\d+$/
// Error names are free-form in JS (any string can be assigned), so only the
// conventional shapes are emitted: "FooError" / "FooException", or a known name.
const ERROR_NAME_RE = /^[A-Z][A-Za-z]*(Error|Exception)$/
const KNOWN_ERROR_NAMES: readonly string[] = [
  'Error',
  'AbortError',
  'TypeError',
  'RangeError',
  'PostgrestError',
  'FetchError',
  'AuthApiError',
  'StorageApiError',
]
/** Capacity of the dedupe map and of the per-tag bucket map; the least recently touched entries go first. */
const MAX_TRACKED = 500

type Safe = string | number | boolean

let now: () => number = () => Date.now()
const recent = new Map<string, number>() // dedupe key -> last sent at
const buckets = new Map<string, { sent: number[]; summaryAt: number }>() // tag -> state

/** Test hook: replace the clock (null restores Date.now). */
export function setLogClock(fn: (() => number) | null): void {
  now = fn ?? (() => Date.now())
}

/** Test hook: forget dedupe and cap state. */
export function resetLogLimiter(): void {
  recent.clear()
  buckets.clear()
}

/** Test hook: how many entries the dedupe and bucket maps hold. */
export function limiterSizes(): { recent: number; buckets: number } {
  return { recent: recent.size, buckets: buckets.size }
}

/** `ew.<key>` names a record id (`ew.id`, `ew.changeId`, `ew.incident_id`, `ew.blotterNo`), so a number under it is identity, not a counter. */
function isIdKey(ewKey: string): boolean {
  const k = ewKey.slice('ew.'.length)
  return k === 'id' || k === 'blotterNo' || /(?:Id|_id)$/.test(k)
}

function safeValue(value: unknown): Safe | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && (UUID_RE.test(value) || SAFE_TOKEN_RE.test(value))) return scrubText(value)
  return undefined
}

type ErrorLike = { code?: unknown; name?: unknown }

function errorLike(value: unknown): ErrorLike | undefined {
  if (value instanceof Error) return value as Error & ErrorLike
  if (value && typeof value === 'object' && typeof (value as { message?: unknown }).message === 'string') {
    return value as ErrorLike
  }
  return undefined
}

/** Only the code and the name of an error — its free text is never read. */
function deriveError(err: ErrorLike, out: Record<string, Safe>): void {
  const code = typeof err.code === 'number' ? String(err.code) : err.code
  if (typeof code === 'string' && (SQLSTATE_RE.test(code) || PGRST_RE.test(code)) && !('ew.error_code' in out)) {
    out['ew.error_code'] = code
  }
  if (typeof err.name === 'string' && (ERROR_NAME_RE.test(err.name) || KNOWN_ERROR_NAMES.includes(err.name)) && !('ew.error_name' in out)) {
    out['ew.error_name'] = err.name
  }
}

function deriveAttributes(attrs: Record<string, unknown>): Record<string, Safe> {
  const out: Record<string, Safe> = {}
  const params = Object.keys(attrs)
    .filter((k) => k.startsWith(PARAMETER_PREFIX))
    .sort((a, b) => Number(a.slice(PARAMETER_PREFIX.length)) - Number(b.slice(PARAMETER_PREFIX.length)))
  for (const k of params) {
    const p = attrs[k]
    if (p === null || typeof p !== 'object') continue
    if (p instanceof Error) {
      deriveError(p, out)
      continue
    }
    const obj = p as Record<string, unknown>
    for (const key of PARAMETER_KEY_ALLOW_LIST) {
      const v = safeValue(obj[key])
      if (v !== undefined && !(`ew.${key}` in out)) out[`ew.${key}`] = v
    }
    const err = errorLike(obj.error)
    if (err) deriveError(err, out)
  }
  // Final pass: whatever string survived the shape checks is pattern-scrubbed too.
  for (const [k, v] of Object.entries(out)) if (typeof v === 'string') out[k] = scrubText(v)
  return out
}

function safeBaseAttributes(attrs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of ALLOWED_ATTRIBUTE_KEYS) {
    const v = attrs[key]
    if (typeof v === 'string') out[key] = scrubText(v)
    else if (typeof v === 'number' || typeof v === 'boolean') out[key] = v
  }
  return out
}

/** Move-to-end write, so Map iteration order is least-recently-touched first. */
function touch<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key)
  map.set(key, value)
}

/** Drop expired entries, then the least recently touched, down to MAX_TRACKED. Never `keep`. */
function trim<V>(map: Map<string, V>, keep: string, expired: (v: V) => boolean): void {
  if (map.size <= MAX_TRACKED) return
  for (const [k, v] of map) if (k !== keep && expired(v)) map.delete(k)
  for (const k of map.keys()) {
    if (map.size <= MAX_TRACKED) break
    if (k !== keep) map.delete(k)
  }
}

/** Dedupe + per-tag cap. Returns the log to send, or null to drop it. */
function limit(log: Log, message: string, ew: Record<string, unknown>, base: Record<string, unknown>): Log | null {
  const t = now()
  // Values live in structured args, not in the message (lint:log-args), so two lines with the same
  // message and different ids (a guard id, a case id, a list key …) are different events: key on every
  // derived STRING attribute and every numeric RECORD id (changeId 7 vs 8). Counters and flags (a count, a
  // chunk offset, ew.truncated) are left out — chosen by KEY, not by type: a counter that ticks between
  // repeats must not defeat the dedupe and drain the tag's 20/min bucket.
  const ids = Object.keys(ew)
    .filter((k) => typeof ew[k] === 'string' || (typeof ew[k] === 'number' && isIdKey(k)))
    .sort()
    .map((k) => `${k}=${String(ew[k])}`)
    .join('\u0001')
  const dedupeKey = `${message}\u0000${ids}`
  const last = recent.get(dedupeKey)
  if (last !== undefined && t - last < DEDUPE_WINDOW_MS) return null

  const tag = TAG_RE.exec(message)?.[0] ?? ''
  const bucket = buckets.get(tag) ?? { sent: [], summaryAt: -Infinity }
  bucket.sent = bucket.sent.filter((at) => t - at < DEDUPE_WINDOW_MS)
  touch(buckets, tag, bucket)
  // Old buckets are only touched when their tag logs again, so expire across all
  // of them. The current bucket is never evicted: it holds the cap state we need.
  if (buckets.size > MAX_TRACKED) {
    for (const b of buckets.values()) b.sent = b.sent.filter((at) => t - at < DEDUPE_WINDOW_MS)
  }
  trim(buckets, tag, (b) => !b.sent.length && t - b.summaryAt >= DEDUPE_WINDOW_MS)
  if (bucket.sent.length >= TAG_CAP_PER_MINUTE) {
    if (t - bucket.summaryAt < DEDUPE_WINDOW_MS) return null
    bucket.summaryAt = t
    const prefix = tag ? `${tag} ` : ''
    // The summary speaks for many lines: it carries no template of its own.
    const { 'sentry.message.template': _template, ...summaryBase } = base
    return {
      ...log,
      message: `${prefix}… further lines dropped this minute (cap ${TAG_CAP_PER_MINUTE})`,
      attributes: { ...summaryBase, 'ew.dropped': true },
    }
  }
  bucket.sent.push(t)
  touch(recent, dedupeKey, t)
  trim(recent, dedupeKey, (at) => t - at >= DEDUPE_WINDOW_MS)
  return { ...log, message, attributes: { ...base, ...ew } }
}

/** Sentry `beforeSendLog` hook: allow-list attributes, rebuild the message, rate-limit. */
export function scrubLog(log: Log): Log | null {
  // `message` may be a ParameterizedString (a String object carrying its raw
  // template values); String() flattens it so those values cannot ride along.
  const raw = String(log.message)
  // Before dedupe / cap so runtime noise never uses up the untagged bucket.
  if (NODE_WARNING_RE.test(raw)) return null

  const attrs = (log.attributes ?? {}) as Record<string, unknown>
  const base = safeBaseAttributes(attrs)
  const ew: Record<string, unknown> = deriveAttributes(attrs)

  // A template can interpolate too (`[x] failed for ${name}`), so it gets the
  // same treatment as a single-argument message: scrub the whole line first (a
  // secret straddling the cut is caught), then keep the tag + at most 160 chars.
  const template = attrs['sentry.message.template']
  const scrubbed = scrubText(typeof template === 'string' ? template : raw)
  const tag = TAG_RE.exec(scrubbed)?.[0] ?? ''
  const rest = scrubbed.slice(tag.length)
  let message = scrubbed
  if (rest.length > MAX_MESSAGE_CHARS) {
    message = tag + rest.slice(0, MAX_MESSAGE_CHARS)
    ew['ew.truncated'] = true
  }
  message = scrubText(message)
  // Keep a template field, but only the bounded message: the full template may
  // hold the interpolated tail that was just cut.
  if (typeof template === 'string') base['sentry.message.template'] = message
  return limit(log, message, ew, base)
}
