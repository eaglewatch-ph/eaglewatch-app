// lib/deployment-stats/past-digests.ts
//
// Readers for the Past digests page (PR 5b, Task 12, P18): the stored weekly emails, the stored monthly-PDF bytes, the cursor, and which
// scopes a viewer may list / preview. Every read goes through the REQUEST's cookie client (RLS: admin tier + active user is the second lock);
// no authorization happens here beyond the scope helpers: the page and the attachment route gate first.
//
// The code deploys BEFORE the migration (P13): a missing table is a plain "nothing yet" result with NO log, never an error.
// Logs carry constant messages only (h14); every Supabase `.error` is checked (h19). Client-safe (no server import): the list component
// takes its labels from here.
import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT } from '@/lib/datetime/pht'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import { MISSING_TABLE_CODES, hasCode } from './schema-errors'
import { DEPARTMENT_SCOPES, type DigestScope } from './weekly-digest'

// The Supabase boundary is untyped while the generated DB types lag the migration.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sb = SupabaseClient<any, any, any>

const WEEKS = 'deployment_stat_digest_weeks'
const ATTACHMENTS = 'deployment_stat_digest_attachments'

export const PAST_DIGESTS_HREF = '/dashboard/admin/deployment/statistics/digests'

/** The order the owner reads scopes in (the report scope <select> uses the same). */
export const SCOPE_ORDER: DigestScope[] = ['owner', 'deployment', 'discipline', 'hr', 'accounting', 'operations']

export function scopeLabel(scope: DigestScope): string {
  return scope === 'owner' ? 'Owner (all departments)' : DEPARTMENT_SCOPES[scope]
}

const isScope = (s: unknown): s is DigestScope => typeof s === 'string' && (SCOPE_ORDER as string[]).includes(s)

type ScopeAccess = Pick<AdminAccess, 'isSuperAdmin' | 'isDepartmentManager' | 'managerClassifications'>

/** A manager's departments as scopes (their classification keys that have a department digest), in reading order. */
function managerScopes(access: ScopeAccess): DigestScope[] {
  return SCOPE_ORDER.filter((s) => s !== 'owner' && (access.managerClassifications as string[]).includes(s))
}

/** "Mine": a super admin gets the owner email (even when also a manager); a department manager their departments' emails; anyone else none. */
export function mineScopes(access: ScopeAccess): DigestScope[] {
  if (access.isSuperAdmin) return ['owner']
  return access.isDepartmentManager ? managerScopes(access) : []
}

/** What a viewer may PREVIEW: a super admin any scope, a department manager only theirs, anyone else nothing. */
export function previewScopes(access: ScopeAccess): DigestScope[] {
  if (access.isSuperAdmin) return [...SCOPE_ORDER]
  return access.isDepartmentManager ? managerScopes(access) : []
}

/** `?preview=` as typed in a URL → a scope the viewer may preview, else null (refused: the page ignores it). */
export function resolvePreviewScope(raw: string | null | undefined, access: ScopeAccess): DigestScope | null {
  if (!isScope(raw)) return null
  return previewScopes(access).includes(raw) ? raw : null
}

// ── Cursor ───────────────────────────────────────────────────────────────────

export type PastDigestCursor = { weekStart: string; scope: DigestScope }

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

export const formatCursor = (c: PastDigestCursor): string => `${c.weekStart}:${c.scope}`

/** A (week, scope) as typed in a URL: exactly a real day and a known scope, else null. */
export function parseDigestKey(week: string | null | undefined, scope: string | null | undefined): PastDigestCursor | null {
  if (!week || !DAY_RE.test(week) || !isScope(scope)) return null
  // "2026-13-45" is shaped like a day but is not one: it must survive a round trip through the day helper.
  try {
    if (addDaysPHT(week, 0) !== week) return null
  } catch {
    return null
  }
  return { weekStart: week, scope }
}

/** `?before=2026-11-09:hr` → the cursor, or null for anything that is not exactly a day and a scope. */
export function parseCursor(raw: string | null | undefined): PastDigestCursor | null {
  if (!raw) return null
  const parts = raw.split(':')
  return parts.length === 2 ? parseDigestKey(parts[0], parts[1]) : null
}

// ── The list ─────────────────────────────────────────────────────────────────

export type PastDigestRow = {
  weekStart: string
  scope: DigestScope
  builtAt: string
  subject: string
  html: string
  provisional: boolean
  coveredThrough: string | null
  /** The frozen weeks row says the monthly PDF was attached (the bytes live in the attachments table). */
  hasAttachment: boolean
}

export type PastDigestsResult =
  | { rows: PastDigestRow[]; next: PastDigestCursor | null }
  | { missing: true }
  | { error: 'read' }

type WeeksDbRow = {
  week_start: string; scope: DigestScope; built_at: string; subject: string; html: string
  provisional: boolean; covered_through: string | null; attachment: 'attached' | 'failed' | null
}

/**
 * Stored weeks, newest first. Keyset paging on (week_start desc, scope asc): the primary key, so the order is unique (h17). `scopes` null =
 * every scope. Asks for one extra row to know whether another page exists; `next` is the cursor of this page's last row.
 */
export async function loadPastDigests(
  sb: Sb,
  opts: { scopes: DigestScope[] | null; before?: PastDigestCursor | null; limit?: number },
): Promise<PastDigestsResult> {
  const limit = opts.limit ?? 20
  if (opts.scopes && opts.scopes.length === 0) return { rows: [], next: null }

  let q = sb.from(WEEKS)
    .select('week_start, scope, built_at, subject, html, provisional, covered_through, attachment')
    .order('week_start', { ascending: false })
    .order('scope', { ascending: true })
  if (opts.scopes) q = q.in('scope', opts.scopes)
  if (opts.before) {
    const { weekStart, scope } = opts.before
    q = q.or(`week_start.lt.${weekStart},and(week_start.eq.${weekStart},scope.gt.${scope})`)
  }
  const { data, error } = await q.limit(limit + 1)
  if (error) {
    if (hasCode(error, MISSING_TABLE_CODES)) return { missing: true }
    console.error('[stats-digest] past digests read failed')
    return { error: 'read' }
  }
  const all = (data ?? []) as WeeksDbRow[]
  const page = all.slice(0, limit)
  const rows = page.map((r): PastDigestRow => ({
    weekStart: r.week_start,
    scope: r.scope,
    builtAt: r.built_at,
    subject: r.subject,
    html: r.html,
    provisional: r.provisional,
    coveredThrough: r.covered_through,
    hasAttachment: r.attachment === 'attached',
  }))
  const last = rows.at(-1)
  return { rows, next: all.length > limit && last ? { weekStart: last.weekStart, scope: last.scope } : null }
}

// ── The stored PDF ───────────────────────────────────────────────────────────

/**
 * PostgREST returns a `bytea` column as the Postgres hex form: `\x` + two hex digits per byte. THE one decoder for it. null for anything
 * else (not a string, no `\x`, odd length, non-hex) and for an empty value: an empty PDF is not a PDF.
 */
export function decodeByteaHex(value: unknown): Buffer | null {
  if (typeof value !== 'string' || !value.startsWith('\\x')) return null
  const hex = value.slice(2)
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null
  return Buffer.from(hex, 'hex')
}

export type DigestAttachmentResult = { filename: string; bytes: Buffer } | { missing: true } | { error: 'read' }

/**
 * The monthly PDF attached to a (week, scope) email. The scope's frozen weeks row must say 'attached' (what was emailed is the truth);
 * then the week's one attachment decision row supplies the bytes. Absent table / row / bytes, or a failed decision: `{ missing }`.
 */
export async function loadDigestAttachment(sb: Sb, weekStart: string, scope: DigestScope): Promise<DigestAttachmentResult> {
  const week = await sb.from(WEEKS).select('attachment').eq('week_start', weekStart).eq('scope', scope).maybeSingle()
  if (week.error) {
    if (hasCode(week.error, MISSING_TABLE_CODES)) return { missing: true }
    console.error('[stats-digest] attachment read failed')
    return { error: 'read' }
  }
  if ((week.data as { attachment: string | null } | null)?.attachment !== 'attached') return { missing: true }

  const att = await sb.from(ATTACHMENTS).select('status, filename, pdf').eq('week_start', weekStart).maybeSingle()
  if (att.error) {
    if (hasCode(att.error, MISSING_TABLE_CODES)) return { missing: true }
    console.error('[stats-digest] attachment read failed')
    return { error: 'read' }
  }
  const row = att.data as { status: string; filename: string | null; pdf: unknown } | null
  if (!row || row.status !== 'attached' || !row.filename) return { missing: true }
  const bytes = decodeByteaHex(row.pdf)
  return bytes ? { filename: row.filename, bytes } : { missing: true }
}
