import {
  IMPORT_FIELDS, storeKey, normalizeCode, normalizeName,
  type NormalizedStoreRow, type ExistingStore, type ImportPlan,
  type FieldChange, type ImportField, type ParseWarning, type NewRow,
  type LayoutSuspectSheet, type CodeChange, type PairedBy, type ReusedCode,
} from './types'
import { evaluateCompleteness } from './completeness'
import { classifyColumnBlanking } from './column-blanking'

/** @param skipBlanksFor fields whose `value → null` must NOT become a change.
 *  Mirrors the doc201 guard (lib/doc201/diff.ts:142): a blank in an export is
 *  overwhelmingly an export hiccup, not an instruction to erase. */
function diffFields(
  row: NormalizedStoreRow,
  existing: ExistingStore,
  skipBlanksFor: ReadonlySet<string>,
): FieldChange[] {
  const changes: FieldChange[] = []
  for (const f of IMPORT_FIELDS) {
    const to = (row[f as keyof NormalizedStoreRow] ?? null) as string | null
    const from = (existing[f as keyof ExistingStore] ?? null) as string | null
    if ((from ?? '') === (to ?? '')) continue
    if (to === null && from !== null && skipBlanksFor.has(f)) continue
    changes.push({ field: f as ImportField, from, to })
  }
  return changes
}

/** storeKey → row. Ignoring leading zeros / whitespace can fold several DB rows
 *  into one key; the OPEN one wins. Shared by the plan and presentUnchangedIds so
 *  both always act on the same row for a folded pair. */
function buildKeyMap(existing: readonly ExistingStore[]): Map<string, ExistingStore> {
  const byKey = new Map<string, ExistingStore>()
  for (const e of existing) {
    const k = storeKey(e.store_code, e.store_name)
    const prev = byKey.get(k)
    if (!prev || (prev.closed_at != null && e.closed_at == null)) byKey.set(k, e)
  }
  return byKey
}

/** The DB's real uniqueness rule (20260624120001_create_mcdo_stores.sql):
 *  (store_code, lower(store_name)) — no zero- or whitespace-folding, closed rows
 *  included. storeKey is deliberately coarser, so occupancy must be checked here. */
function indexKey(code: string, name: string): string {
  return `${code}|${(name ?? '').toLowerCase()}`
}

/** index key → ids of every DB row holding it (open or closed). */
export function buildIndexOccupancy(existing: readonly ExistingStore[]): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const e of existing) {
    const k = indexKey(e.store_code, e.store_name)
    const g = out.get(k)
    if (g) g.push(e.id); else out.set(k, [e.id])
  }
  return out
}

/** True when writing (code, name) onto row `id` would hit another row's unique-index entry. */
export function targetOccupiedByOther(
  occupancy: ReadonlyMap<string, readonly string[]>, id: string, code: string, name: string,
): boolean {
  return (occupancy.get(indexKey(code, name)) ?? []).some((other) => other !== id)
}

type Pair = {
  /** The EXISTING row's key — used for decisions, presentKeys and closures. */
  key: string
  row: NormalizedStoreRow
  existing: ExistingStore
  /** Set only when the FILE row's own key differs (recode / rename pairing). */
  fileKey?: string
  pairedBy?: PairedBy
  recode?: CodeChange
}

/** Group `items` by `keyOf`. */
function groupBy<T>(items: readonly T[], keyOf: (t: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const it of items) {
    const k = keyOf(it)
    const g = out.get(k)
    if (g) g.push(it); else out.set(k, [it])
  }
  return out
}

/** Fallback pairing over rows the exact (code, name) pass left unmatched: a
 *  leftover file row is the SAME store as a leftover existing row when they
 *  agree on `groupKey` and that agreement is unique on BOTH sides. Any
 *  ambiguity pairs nothing — the rows then stay new / closed, which is the safe
 *  outcome (the operator sees them and nothing is silently merged). Among
 *  several existing candidates an OPEN row is preferred over closed ones.
 *  `openOnly` drops closed candidates altogether: used for the code-only rename
 *  pass, because store_code is not a unique identity (codes get reused), so a
 *  closed record must not be renamed or reopened on a code match alone. */
function pairLeftovers(
  fileLeft: { row: NormalizedStoreRow; fileKey: string }[],
  existLeft: ExistingStore[],
  fileGroup: (r: NormalizedStoreRow) => string,
  existGroup: (e: ExistingStore) => string,
  taken: ReadonlySet<string>,
  openOnly = false,
): { row: NormalizedStoreRow; fileKey: string; existing: ExistingStore }[] {
  const fGroups = groupBy(fileLeft, (f) => fileGroup(f.row))
  const eGroups = groupBy(existLeft, existGroup)
  const out: { row: NormalizedStoreRow; fileKey: string; existing: ExistingStore }[] = []
  for (const [g, fs] of fGroups) {
    if (fs.length !== 1) continue
    const es = eGroups.get(g)
    if (!es) continue
    const open = es.filter((e) => e.closed_at == null)
    const pool = open.length > 0 || openOnly ? open : es
    if (pool.length !== 1) continue
    // The file row's own key must be free — a pairing may never land on a key
    // another existing row already holds (cannot happen via leftovers; belt and braces).
    if (taken.has(fs[0].fileKey)) continue
    out.push({ ...fs[0], existing: pool[0] })
  }
  return out
}

/** Ids of existing rows a withheld tab protects. A held-out key is a FILE key: when the
 *  store was recoded or renamed in the chart, the DB holds a different key, so exact-key
 *  protection alone would let the old row be closed or paired with another tab's leftover.
 *  Such a row is also protected when its normalized NAME (or CODE) is carried by exactly
 *  one existing row and matches the name (or code) part of a held-out key. Anything
 *  ambiguous protects nothing by that rule: it is not known which row the key meant. */
function protectedByHeldOut(existing: readonly ExistingStore[], heldOut: ReadonlySet<string>): Set<string> {
  const out = new Set<string>()
  if (heldOut.size === 0) return out
  const heldNames = new Set<string>()
  const heldCodes = new Set<string>()
  for (const k of heldOut) {
    const i = k.indexOf('|')
    if (i < 0) continue
    heldCodes.add(k.slice(0, i))
    heldNames.add(k.slice(i + 1))
  }
  const byName = groupBy(existing, (e) => normalizeName(e.store_name))
  const byCode = groupBy(existing, (e) => normalizeCode(e.store_code))
  for (const e of existing) {
    const name = normalizeName(e.store_name)
    const code = normalizeCode(e.store_code)
    if (
      heldOut.has(storeKey(e.store_code, e.store_name)) ||
      (heldNames.has(name) && byName.get(name)?.length === 1) ||
      (heldCodes.has(code) && byCode.get(code)?.length === 1)
    ) out.add(e.id)
  }
  return out
}

export function computeImportPlan(
  parsed: NormalizedStoreRow[],
  existing: ExistingStore[],
  opts: {
    quarter: string
    warnings?: ParseWarning[]
    /** Signal A from the parser. Empty on the xlsx path. */
    absentFields?: readonly ImportField[]
    presenceBasis?: 'header' | 'inferred'
    /** Operator opt-in. Validated here — an `absent` field is never honoured. */
    applyBlanks?: readonly ImportField[]
    /** storeKey()s withheld by the layout guard. Present in the FILE but not
     *  trustworthy, so they must not be read AND must not be closed. */
    heldOutKeys?: readonly string[]
    layoutSuspectSheets?: readonly LayoutSuspectSheet[]
    /** Positional tabs that yielded nothing. Their stores cannot be identified,
     *  so there is no key to exempt — closures pause file-wide instead. */
    zeroStoreSheets?: readonly string[]
    /** storeKey()s of FILE rows the operator wants imported as new stores: they skip
     *  both fallback passes. Keys naming no file row are ignored. */
    forceNewKeys?: readonly string[]
  },
): ImportPlan {
  const heldOut = new Set<string>(opts.heldOutKeys ?? [])
  const forceNew = new Set<string>(opts.forceNewKeys ?? [])
  const heldIds = protectedByHeldOut(existing, heldOut)
  const byKey = buildKeyMap(existing)
  const occupancy = buildIndexOccupancy(existing)
  // Index entries this plan's own writes will claim (two pairings may not share one).
  const claimedTargets = new Set<string>()
  const occupiedWarnings: ParseWarning[] = []

  // ---- Pass 1: pair file rows with DB rows -------------------------------
  // Column blanking is a property of the whole file, so it has to be known
  // BEFORE any row is diffed — hence two passes rather than one.
  const presentKeys = new Set<string>()
  const pairs: Pair[] = []
  const fileLeft: { row: NormalizedStoreRow; fileKey: string }[] = []
  const exactKeys = new Set<string>()
  for (const row of parsed) {
    const key = storeKey(row.store_code, row.store_name)
    const match = byKey.get(key)
    if (!match) { fileLeft.push({ row, fileKey: key }); continue }
    presentKeys.add(key)
    exactKeys.add(key)
    pairs.push({ key, row, existing: match })
  }

  // Fallback: a store whose code or name changed between charts is the SAME
  // store (it carries a detachment link, manual edits, history) — closing it and
  // inserting a lookalike would lose all of that. Existing rows a held-out tab
  // protects are never candidates.
  const existLeft = [...byKey.entries()]
    .filter(([k, e]) => !exactKeys.has(k) && !heldIds.has(e.id))
    .map(([, e]) => e)
  const claimed = new Set<string>()
  const adopt = (
    found: { row: NormalizedStoreRow; fileKey: string; existing: ExistingStore }[],
    withRecode: boolean,
    pairedBy: PairedBy,
  ) => {
    for (const f of found) {
      const key = storeKey(f.existing.store_code, f.existing.store_name)
      presentKeys.add(key)
      claimed.add(f.fileKey)
      pairs.push({
        key, row: f.row, existing: f.existing, fileKey: f.fileKey, pairedBy,
        recode: withRecode && normalizeCode(f.existing.store_code) !== normalizeCode(f.row.store_code)
          ? { from: f.existing.store_code, to: f.row.store_code }
          : undefined,
      })
      const i = existLeft.indexOf(f.existing)
      if (i >= 0) existLeft.splice(i, 1)
    }
  }
  const takenKeys = new Set(byKey.keys())
  // (a) RECODE: same name, different code. Runs first so a moved store is not
  // mistaken for a rename of whatever else sits on its old/new code.
  const pairable = fileLeft.filter((f) => !forceNew.has(f.fileKey))
  adopt(pairLeftovers(
    pairable, existLeft,
    (r) => normalizeName(r.store_name), (e) => normalizeName(e.store_name), takenKeys,
  ), true, 'recode')
  // (b) RENAME: same code (leading zeros ignored), different name. OPEN rows only: a code can be
  // reused by a new store, so a closed record is never renamed/reopened on the code alone.
  adopt(pairLeftovers(
    pairable.filter((f) => !claimed.has(f.fileKey)), existLeft,
    (r) => normalizeCode(r.store_code), (e) => normalizeCode(e.store_code), takenKeys, true,
  ), false, 'rename')

  // For a forced row, remember who it WOULD have paired with, so the preview can offer to undo it.
  const wouldPair = new Map<string, ExistingStore>()
  const forced = fileLeft.filter((f) => forceNew.has(f.fileKey))
  if (forced.length > 0) {
    for (const [fileGroup, existGroup, openOnly] of [
      [(r: NormalizedStoreRow) => normalizeName(r.store_name), (e: ExistingStore) => normalizeName(e.store_name), false],
      [(r: NormalizedStoreRow) => normalizeCode(r.store_code), (e: ExistingStore) => normalizeCode(e.store_code), true],
    ] as const) {
      for (const f of pairLeftovers(forced.filter((x) => !wouldPair.has(x.fileKey)), existLeft, fileGroup, existGroup, takenKeys, openOnly)) {
        wouldPair.set(f.fileKey, f.existing)
      }
    }
  }

  const newRows: NewRow[] = []
  for (const f of fileLeft) {
    if (claimed.has(f.fileKey)) continue
    presentKeys.add(f.fileKey)
    const would = wouldPair.get(f.fileKey)
    newRows.push({
      key: f.fileKey, row: f.row,
      ...(forceNew.has(f.fileKey) ? { forcedNew: true as const } : {}),
      ...(would ? { pairableWith: { id: would.id, store_code: would.store_code, store_name: would.store_name } } : {}),
    })
  }

  const columnBlanking = classifyColumnBlanking({
    pairs,
    absentFields: opts.absentFields ?? [],
    basis: opts.presenceBasis ?? 'inferred',
  })

  // Only a `partial` field is ever applicable. An `absent` column is not in the
  // file at all, so there is no operator intent to honour — and this is the
  // server-side re-validation, not a client courtesy.
  const eligible = new Set<string>(columnBlanking.filter((c) => c.status === 'partial').map((c) => c.field))
  const blanksApplied = [...new Set(opts.applyBlanks ?? [])].filter((f) => eligible.has(f))
  const applied = new Set<string>(blanksApplied)
  const skipBlanksFor = new Set<string>(IMPORT_FIELDS.filter((f) => !applied.has(f)))

  const plan: ImportPlan = {
    quarter: opts.quarter,
    newRows, changedClean: [], changedConflict: [], reopened: [], closed: [],
    unchangedCount: 0, warnings: opts.warnings ?? [],
    completeness: { parsedPresent: 0, currentActive: 0, closuresPaused: false, closeConfirmRequired: false },
    columnBlanking, blanksApplied,
    layoutSuspectSheets: [...(opts.layoutSuspectSheets ?? [])],
  }

  // ---- Pass 2: diff ------------------------------------------------------
  for (const { key, row, existing: match, fileKey, pairedBy, recode: pairedRecode } of pairs) {
    let changes = diffFields(row, match, skipBlanksFor)
    let recode = pairedRecode
    // A store_name / store_code write must land on a free (store_code, lower(store_name))
    // index entry. storeKey folds spellings the index keeps apart, so the target can be
    // another row's (open OR closed): never schedule that write — commit would fail on
    // the unique index after other writes had already landed — flag it instead.
    const nameChanged = changes.some((c) => c.field === 'store_name')
    if (nameChanged || recode) {
      const finalCode = recode ? recode.to : match.store_code
      const finalName = nameChanged ? row.store_name : match.store_name
      const ownEntry = indexKey(match.store_code, match.store_name) === indexKey(finalCode, finalName)
      const target = indexKey(finalCode, finalName)
      if (!ownEntry && (targetOccupiedByOther(occupancy, match.id, finalCode, finalName) || claimedTargets.has(target))) {
        changes = changes.filter((c) => c.field !== 'store_name')
        recode = undefined
        occupiedWarnings.push({
          sheet: null,
          rowRef: `${row.store_code} ${row.store_name}`,
          reason: `Store code/name already held by another store row (open or closed): kept ${match.store_code} ${match.store_name}; resolve the duplicate by hand.`,
          raw: `${match.store_code} | ${match.store_name} -> ${finalCode} | ${finalName}`,
          rescuable: false,
        })
      } else if (!ownEntry) {
        claimedTargets.add(target)
      }
    }
    const wasClosed = match.closed_at != null
    // A recode alone is not a conflict: the code is identity tracking, so it is
    // applied whichever side the operator picks (see commitImport).
    const isConflict = match.manually_edited && changes.length > 0
    const extra = { ...(fileKey ? { fileKey } : {}), ...(pairedBy ? { pairedBy } : {}), ...(recode ? { recode } : {}) }

    if (isConflict) {
      plan.changedConflict.push({ key, id: match.id, row, changes, reopen: wasClosed, ...extra })
    } else if (wasClosed) {
      plan.reopened.push({ key, id: match.id, row, changes, ...extra })
    } else if (changes.length > 0 || recode) {
      plan.changedClean.push({ key, id: match.id, row, changes, reopen: false, ...extra })
    } else {
      plan.unchangedCount++
    }
  }

  // Closed = currently-active DB rows absent from the file.
  // A withheld store is NOT absent — it was in the file, we just could not
  // trust its cells. Closing it would turn a layout glitch into mass closures.
  const currentActive = existing.filter((e) => e.closed_at == null)
  const candidateClosures = currentActive
    .filter((e) => {
      const key = storeKey(e.store_code, e.store_name)
      return !presentKeys.has(key) && !heldOut.has(key) && !heldIds.has(e.id)
    })
    .map((e) => ({ key: storeKey(e.store_code, e.store_name), id: e.id, store_code: e.store_code, store_name: e.store_name }))

  const base = evaluateCompleteness({
    parsedPresent: presentKeys.size,
    currentActive: currentActive.length,
    closedCount: candidateClosures.length,
  })
  // A tab that produced NOTHING is unlike a withheld tab: we never learned which
  // stores were on it, so no key can be exempted. Its stores would look absent
  // and be offered for closure. Pause file-wide — the ratio guard alone doesn't
  // catch it when only one tab of fourteen fails.
  const hadZeroStoreSheet = (opts.zeroStoreSheets?.length ?? 0) > 0
  const completeness = hadZeroStoreSheet
    ? { ...base, closuresPaused: true, closeConfirmRequired: false }
    : base
  plan.completeness = completeness
  plan.warnings = [...plan.warnings, ...occupiedWarnings]
  plan.closed = completeness.closuresPaused ? [] : candidateClosures

  // A new row on the code of a closed store (or of one this import closes) is often the same site
  // under a re-used code: say so, so the operator can re-link its detachment after importing.
  if (plan.newRows.length > 0) {
    const pairedIds = new Set(pairs.map((p) => p.existing.id))
    const closedNow = new Set(plan.closed.map((c) => c.id))
    const holders = new Map<string, { e: ExistingStore; closedAlready: boolean }>()
    for (const e of existing) {
      const alreadyClosed = e.closed_at != null && !pairedIds.has(e.id)
      if (!alreadyClosed && !closedNow.has(e.id)) continue
      const code = normalizeCode(e.store_code)
      const prev = holders.get(code)
      // This import's own closure first, then the most recently closed row.
      const better = !prev
        || (!alreadyClosed && prev.closedAlready)
        || (alreadyClosed === prev.closedAlready && (e.closed_at ?? '') > (prev.e.closed_at ?? ''))
      if (better) holders.set(code, { e, closedAlready: alreadyClosed })
    }
    plan.newRows = plan.newRows.map((n) => {
      const h = holders.get(normalizeCode(n.row.store_code))
      if (!h) return n
      const reusesCodeOf: ReusedCode = {
        id: h.e.id, store_code: h.e.store_code, store_name: h.e.store_name,
        closedAlready: h.closedAlready, detachmentId: h.e.detachment_id ?? null,
      }
      return { ...n, reusesCodeOf }
    })
  }
  plan._presentKeys = presentKeys
  return plan
}

// IDs of existing rows that were PRESENT in the file but landed in no change
// bucket (so they still need a "seen this quarter" stamp).
export function presentUnchangedIds(plan: ImportPlan, existing: ExistingStore[]): string[] {
  const byKey = buildKeyMap(existing)
  const changed = new Set<string>([...plan.changedClean, ...plan.changedConflict, ...plan.reopened].map((c) => c.key))
  const ids: string[] = []
  for (const [key, e] of byKey) {
    if (changed.has(key)) continue
    if (plan.closed.some((c) => c.id === e.id)) continue
    if (plan._presentKeys?.has(key)) ids.push(e.id)
  }
  return ids
}
