// lib/soundoff/one-store-per-day.ts
//
// Owner ruling 2026-10-19: "guards shouldn't work two stores the same day —
// this shouldn't be allowed."
//
// A guard's LIVE sound-offs (start / end / day-off; live = `deleted_at IS NULL`,
// the only liveness column the table has) may not sit at two different
// detachments on one ANCHORED work date. The anchor is the one the DTR cell
// uses (SQL soundoff_work_date / `anchorAt`): a start or day-off is its own PHT
// date, an End is the PHT date of the open Start it closes — so a night shift
// that ends on D+1 still belongs to D.
//
// App-level, like lib/dar/duplicate-guard.ts (the precedent this matches): the
// date an End anchors to is derived from OTHER rows, so no unique index can
// express the rule. Every write that can put a sound-off on a store/date calls
// `checkOneStorePerDay` first: the guard's own file (submitGuardSoundoff), the
// guard/admin edit (updateGuardSoundoff — the only edit that can change store or
// type; it also refuses a type change that re-anchors a neighbouring End onto a
// date that holds another store) and the SA backfill (createGuardSoundoffAsSA). The SA edit-with-reason
// writes only hours/shift/reason, so it cannot create a clash and does not call it.
//
// The read MUST be given a client that sees every row of the guard (service
// role): a guard's session cannot see SA-filed rows (guard_soundoffs SELECT
// RLS), which would make the check pass vacuously. It is read-only and pinned
// to one guard id the server itself resolved.

import { formatDatePHT } from '@/lib/datetime/pht'
import { loadGuardNames } from '@/lib/dar/duplicate-guard'
import { anchorAt, loadGuardStartEndRows, type StartEndRow } from '@/lib/soundoff/edit-lock'

export type OneStoreRow = StartEndRow

const DAY_MS = 24 * 60 * 60 * 1000
// Same horizon edit-lock uses for "how far back/forward can an anchoring row be".
const LOOKBACK_DAYS = 31
const LOOKAHEAD_DAYS = 2

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Client = { from: (table: string) => any }

const READ_FAILED =
  "Couldn't check this guard's other sound-offs for the day — try again."

const ms = (iso: string) => Date.parse(iso)

/**
 * Whether writing `candidate` leaves two stores on one anchored work date, and
 * which date/rows. Pure. `rows` are the guard's live sound-offs of every type AS
 * THEY ARE NOW (an edited row is in there under its old values); a row whose id is
 * the candidate's is replaced by it, a new candidate is added. Rows with no
 * detachment name nothing and clash with nothing.
 *
 * Only a conflict the CHANGE CREATES is refused (R12-F1). A clash is a pair of rows at
 * different stores on one anchored date; it is keyed by both rows' id, store and
 * anchored date (`anchorAt`, the SQL rule), before and after the change, and a pair
 * that is identical before and after is old news: a day that already held two stores
 * (filed before the rule) does not freeze its rows, so correcting only the shift or
 * hours of one of them goes through. Two kinds of new clash are refused:
 *  1. the candidate's own anchored date now holds another store's row (a new row, a
 *     move to another store, a type change that lands it on such a date);
 *  2. the change RE-ANCHORS another row onto a different date (a Start edited to a
 *     day-off leaves its End an orphan on its own date, D+1 for a night shift) and
 *     that new date holds a different store.
 * The first clash found is returned (kind 1 first); `conflicts` is empty when none.
 */
export function findOneStoreConflicts(
  rows: OneStoreRow[],
  candidate: OneStoreRow,
): { workDate: string; conflicts: OneStoreRow[] } {
  const byTime = (list: OneStoreRow[]) => [...list].sort((a, b) => ms(a.submitted_at) - ms(b.submitted_at))
  const datesOf = (list: OneStoreRow[]) => new Map(list.map((r, i) => [r.id, anchorAt(list, i).workDate]))
  const before = byTime(rows)
  const after = byTime([...rows.filter((r) => r.id !== candidate.id), candidate])
  const beforeDate = datesOf(before)
  const afterDate = datesOf(after)
  // the other rows of `list` at a different store than `moved` on `date`
  const clashesWith = (list: OneStoreRow[], dates: Map<string, string>, moved: OneStoreRow, date: string) =>
    !moved.detachment_id
      ? []
      : list.filter((r) =>
          r.id !== moved.id && !!r.detachment_id && r.detachment_id !== moved.detachment_id && dates.get(r.id) === date)
  // one clash, identified by what makes it a clash: both rows, their stores and the date they share
  const pairKey = (a: OneStoreRow, b: OneStoreRow, date: string) =>
    [`${a.id}@${a.detachment_id}`, `${b.id}@${b.detachment_id}`].sort().join('|') + `|${date}`
  const existing = new Set<string>()
  for (const r of before) {
    const date = beforeDate.get(r.id) as string
    for (const o of clashesWith(before, beforeDate, r, date)) existing.add(pairKey(r, o, date))
  }
  // only the rows of the clash that this change brings into being
  const created = (r: OneStoreRow, date: string) =>
    clashesWith(after, afterDate, r, date).filter((o) => !existing.has(pairKey(r, o, date)))

  const workDate = afterDate.get(candidate.id) as string
  const own = created(candidate, workDate)
  if (own.length > 0) return { workDate, conflicts: own }
  for (const r of after) {
    if (r.id === candidate.id) continue
    const date = afterDate.get(r.id) as string
    if (beforeDate.get(r.id) === date) continue   // not re-anchored by this change
    const moved = created(r, date)
    if (moved.length > 0) return { workDate: date, conflicts: moved }
  }
  return { workDate, conflicts: [] }
}

/** `You already have a sound-off at Store A on October 12, 2026. …` */
export function oneStoreMessage(storeNames: string[], workDate: string, who: string): string {
  const names = Array.from(new Set(storeNames))
  const head = names.slice(0, 3)
  const list = head.length > 1 ? `${head.slice(0, -1).join(', ')} and ${head[head.length - 1]}` : head[0]
  const more = names.length > 3 ? ` +${names.length - 3} more` : ''
  const verb = who === 'You' ? 'have' : 'has'
  return `${who} already ${verb} a sound-off at ${list}${more} on ${formatDatePHT(workDate)}. A guard can only work one store per day. Delete or correct that sound-off first, or file this one at the same store.`
}

/**
 * null = allowed; `{ error }` = refused (or unreadable — fails CLOSED, never
 * waves the write through). `submittedAt` is the instant the row will carry
 * (an edit keeps its own; a new self-filed row is "now"; a backfill is PHT
 * noon). `excludeId` is the row being edited.
 */
export async function checkOneStorePerDay(
  client: Client,
  args: {
    guardId: string
    type: string
    detachmentId: string | null
    submittedAt: string
    excludeId?: string
    /** An edit that changes the row's type (only then can a row without a store re-anchor another row). */
    typeChanged?: boolean
    /** `'self'` words the message "You already have…"; `'guard'` names the guard. */
    subject: 'self' | 'guard'
    /**
     * The detachments the CALLER may see: `null` = all (admin, or the guard's own
     * file), a list = only those, or a function returning one (called only when a
     * clash is found). A clash at a store outside it is reported as "another store"
     * — never named — and nothing else about the row leaves this function: the
     * result is only an error sentence.
     */
    visibleDetachmentIds?: string[] | null | (() => Promise<string[] | null>)
    /** The guard's start/end rows the caller already judged (and a locked RPC pins): used instead of reading them again. Day-off rows
     *  are still read here (a stated boundary of the pin). */
    startEnd?: OneStoreRow[]
  },
): Promise<{ error: string } | null> {
  // A row with no store has nothing to compare - unless this is an edit that CHANGES its type: that can re-anchor a neighbouring End (Start -> day-off).
  if (!args.detachmentId && !(args.excludeId && args.typeChanged)) return null
  const center = ms(args.submittedAt)
  if (Number.isNaN(center)) return { error: READ_FAILED }

  const startEnd = args.startEnd ?? await loadGuardStartEndRows(client, args.guardId, args.submittedAt)
  if (!startEnd) return { error: READ_FAILED }
  const { data: dayOffs, error } = await client
    .from('guard_soundoffs')
    .select('id, type, submitted_at, detachment_id')
    .eq('guard_id', args.guardId)
    .eq('type', 'day_off')
    .is('deleted_at', null)
    .gte('submitted_at', new Date(center - LOOKBACK_DAYS * DAY_MS).toISOString())
    .lte('submitted_at', new Date(center + LOOKAHEAD_DAYS * DAY_MS).toISOString())
  if (error) return { error: READ_FAILED }
  const dayOffRows = Array.isArray(dayOffs) ? (dayOffs as OneStoreRow[]) : []
  if (dayOffRows.some((r) => Number.isNaN(ms(r.submitted_at)))) return { error: READ_FAILED }

  const candidate: OneStoreRow = {
    id: args.excludeId ?? '__candidate__',
    type: args.type,
    submitted_at: args.submittedAt,
    detachment_id: args.detachmentId,
  }
  const { workDate, conflicts } = findOneStoreConflicts([...startEnd, ...dayOffRows], candidate)
  if (conflicts.length === 0) return null

  const ids = Array.from(new Set(conflicts.map((c) => c.detachment_id as string)))
  const { data: dets } = await client.from('detachments').select('id, name').in('id', ids)
  const nameById = new Map<string, string>()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const d of ((dets ?? []) as any[])) if (d?.id && d?.name) nameById.set(String(d.id), String(d.name))
  const visible = typeof args.visibleDetachmentIds === 'function'
    ? await args.visibleDetachmentIds()
    : args.visibleDetachmentIds ?? null
  const hidden = visible !== null && ids.some((id) => !visible.includes(id))
  const stores = hidden ? ['another store'] : ids.map((id) => nameById.get(id) ?? 'another store')

  const who = args.subject === 'self' ? 'You' : (await loadGuardNames(client, [args.guardId]))(args.guardId)
  return { error: oneStoreMessage(stores, workDate, who) }
}

// ---- The database's own answer (#2573) -------------------------------------------------------------------------------------------
// The database re-judges every save of a guard sound-off under the guard lock (trigger on guard_soundoffs): SQLSTATE EWS01 = this save
// would put the guard at two stores on one work date. It cannot name the other store (the guard's own session cannot even read an
// SA-filed row), so the refusal is one fixed sentence. The same trigger refuses a save inside a non-READ COMMITTED transaction and one
// statement that both inserts and updates counted rows (P0001, messages below): neither is the user's doing, so they get the retry text.

export const ONE_STORE_DB_REFUSAL =
  'A guard can only work one store per day, and this change would put the guard at two stores on one day (Manila time). Delete or correct the other sound-off first, or keep this one at the same store.'
/** The guard's own submit: "You", never "the guard". */
export const ONE_STORE_DB_REFUSAL_SELF =
  'You can only work one store per day, and this sound-off would put you at two stores on one day (Manila time). File it at the same store, or ask your admin to correct the other one.'
export const ONE_STORE_DB_UNCHECKABLE = 'This change could not be checked safely against the guard\'s other sound-offs. Try again.'

type DbErr = { code?: unknown; message?: unknown } | null | undefined

/** True for the trigger's three refusals: EWS01 (a clash), one_store_isolation, one_store_mixed_statement. */
export function isOneStoreViolation(error: unknown): boolean {
  const e = error as DbErr
  if (!e) return false
  if (e.code === 'EWS01') return true
  return e.code === 'P0001' && (e.message === 'one_store_isolation' || e.message === 'one_store_mixed_statement')
}

/** The fixed sentence for a refusal `isOneStoreViolation` accepted. `self` = the guard filing their own sound-off. */
export function oneStoreDbMessage(error: unknown, self = false): string {
  return (error as DbErr)?.code === 'EWS01' ? (self ? ONE_STORE_DB_REFUSAL_SELF : ONE_STORE_DB_REFUSAL) : ONE_STORE_DB_UNCHECKABLE
}
