// components/post-proposals/editor-state.ts — pure reducer behind the
// proposal editor grid. NO JSX / DOM here (the components that render this
// state live in a separate task); this file only turns grid edits into
// `ProposalItem`s.
//
// THE CRITICAL RULE (see lib/post-proposals/types.ts, and the fuller
// rationale in lib/post-proposals/fields.ts): when a live post is edited,
// the derived `op:'update'` item must carry the FULL field set, not just the
// changed field, plus `expected_updated_at = live.updated_at`. Every code
// path below that produces an `op:'update'` item goes through
// `liveFieldSnapshot` / `itemFieldSnapshot` so the full set is always
// present.
import { WEEKDAYS, type LivePost, type Proposal, type ProposalItem } from '@/lib/post-proposals/types'
import { EDITABLE_KEYS, liveFieldSnapshot, type EditableProposalFields } from '@/lib/post-proposals/fields'
import { nextPostCode } from '@/lib/post-proposals/seed'

export type EditorState = { items: ProposalItem[]; dirty: boolean }

export const initialEditorState: EditorState = { items: [], dirty: false }

// Compared for the "edit-then-revert drops the item" rule. `note` is
// deliberately excluded — a live post has no note, so it plays no part in
// deciding whether an update item is a no-op against the live table.
const COMPARE_KEYS = EDITABLE_KEYS.filter(k => k !== 'note')

export type EditorAction =
  | { type: 'savedItems'; items: ProposalItem[] }
  | { type: 'addRow' }
  | { type: 'editRow'; clientKey: string; patch: Partial<EditableProposalFields> }
  | { type: 'removeRow'; clientKey: string }
  | { type: 'duplicate'; keys: string[]; newKeys: string[] }
  | { type: 'bulkEdit'; keys: string[]; patch: Partial<EditableProposalFields> }
  | { type: 'bulkDeactivate'; keys: string[]; note: string }
  | { type: 'markDeactivate'; clientKey: string; note: string }
  | { type: 'reactivate'; postId: string }
  | { type: 'seed'; items: ProposalItem[] }
  | { type: 'pasteAccept'; items: ProposalItem[] }
  | { type: 'setArea'; clientKey: string; areaId: string | null; areaName: string | null }
  | { type: 'loadProposal'; proposal: Proposal }
  | { type: 'requestClosed'; closedItems: ProposalItem[]; rejected: boolean }

/** Action-creator helpers — ergonomic `dispatch(editorActions.editRow(...))` call sites. */
export const editorActions = {
  addRow: (): EditorAction => ({ type: 'addRow' }),
  editRow: (clientKey: string, patch: Partial<EditableProposalFields>): EditorAction => ({ type: 'editRow', clientKey, patch }),
  removeRow: (clientKey: string): EditorAction => ({ type: 'removeRow', clientKey }),
  bulkEdit: (keys: string[], patch: Partial<EditableProposalFields>): EditorAction => ({ type: 'bulkEdit', keys, patch }),
  bulkDeactivate: (keys: string[], note: string): EditorAction => ({ type: 'bulkDeactivate', keys, note }),
  /** The new rows' keys are minted here, so the caller can find the rows afterwards and the reducer stays pure. */
  duplicate: (keys: string[]): Extract<EditorAction, { type: 'duplicate' }> => ({ type: 'duplicate', keys, newKeys: keys.map(() => `new:${genClientKey()}`) }),
  markDeactivate: (clientKey: string, note: string): EditorAction => ({ type: 'markDeactivate', clientKey, note }),
  reactivate: (postId: string): EditorAction => ({ type: 'reactivate', postId }),
  seed: (items: ProposalItem[]): EditorAction => ({ type: 'seed', items }),
  pasteAccept: (items: ProposalItem[]): EditorAction => ({ type: 'pasteAccept', items }),
  setArea: (clientKey: string, areaId: string | null, areaName: string | null): EditorAction => ({ type: 'setArea', clientKey, areaId, areaName }),
  loadProposal: (proposal: Proposal): EditorAction => ({ type: 'loadProposal', proposal }),
  requestClosed: (closedItems: ProposalItem[], rejected: boolean): EditorAction => ({ type: 'requestClosed', closedItems, rejected }),
}

// ---------------------------------------------------------------------
// Field snapshots
// ---------------------------------------------------------------------

/** Mirrors lib/post-proposals/apply-preview.ts's applyItemsToPosts COALESCE
 *  rules exactly — the canonical merge semantics for an op:'update' item
 *  against its live post (five fields fall back to live when null, five
 *  apply unconditionally so a proposal can clear them). */
export function itemToFields(item: ProposalItem, live: LivePost | null): EditableProposalFields {
  return {
    post_code: item.post_code ?? live?.post_code ?? '',
    post_name: item.post_name ?? live?.post_name ?? '',
    shift_filter: item.shift_filter ?? live?.shift_filter ?? 'DS',
    days_active: item.days_active ?? live?.days_active ?? [],
    post_type: item.post_type ?? live?.post_type ?? 'permanent',
    command_role: item.command_role,
    ds_start: item.ds_start, ds_end: item.ds_end, ns_start: item.ns_start, ns_end: item.ns_end,
    area_id: item.area_id, area_name: item.area_name,
    note: item.note,
  }
}

function itemFieldSnapshot(item: ProposalItem): EditableProposalFields {
  return {
    post_code: item.post_code, post_name: item.post_name, shift_filter: item.shift_filter,
    command_role: item.command_role, days_active: item.days_active, post_type: item.post_type,
    ds_start: item.ds_start, ds_end: item.ds_end, ns_start: item.ns_start, ns_end: item.ns_end,
    area_id: item.area_id, area_name: item.area_name, note: item.note,
  }
}

function arraysEqual(a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean {
  const aa = a ?? [], bb = b ?? []
  return aa.length === bb.length && aa.every((v, i) => v === bb[i])
}

/** Field-by-field comparison against the live table, over COMPARE_KEYS only. */
function fieldsEqual(a: EditableProposalFields, b: EditableProposalFields): boolean {
  for (const k of COMPARE_KEYS) {
    if (k === 'days_active') {
      if (!arraysEqual(a.days_active, b.days_active)) return false
      continue
    }
    if (a[k] !== b[k]) return false
  }
  return true
}

// ---------------------------------------------------------------------
// Saved-content equality (lost-response recovery)
// ---------------------------------------------------------------------

// Postgres hands a `time` back as HH:MM:SS and a timestamptz as `+00:00`, where
// the editor sent HH:MM and `Z`: bring both sides to one spelling. Anything that
// does not parse as either is compared as it is.
function normTime(v: string | null): string | null {
  return v !== null && /^\d\d:\d\d$/.test(v) ? `${v}:00` : v
}
function normStamp(v: string | null): string | null {
  const m = v === null ? null : /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:\.(\d+))?(?:Z|[+-]00(?::?00)?)$/.exec(v)
  return m ? `${m[1]}T${m[2]}.${(m[3] ?? '').padEnd(6, '0')}Z` : v
}

function savedShape(item: ProposalItem, index: number): unknown[] {
  return [
    item.op, item.post_id, normStamp(item.expected_updated_at), item.sort_order ?? index,
    item.post_code, item.post_name, item.shift_filter, item.command_role, item.days_active === null || item.days_active === undefined ? null : item.days_active.join(','), item.post_type,
    item.area_id, item.area_name, normTime(item.ds_start), normTime(item.ds_end), normTime(item.ns_start), normTime(item.ns_end), item.note,
  ]
}

/** True when two item lists would be the same saved draft: every column the save writes, in order, ignoring the
 *  client-only `clientKey` and the server `id` (a persisted item's key is its row id). The ONLY test a lost-response
 *  recovery may use to decide that a draft it did not see being written is the user's own save. */
export function sameSavedContent(a: readonly ProposalItem[], b: readonly ProposalItem[]): boolean {
  if (a.length !== b.length) return false
  // Rows tied on sort_order come back in no promised order, so ties are ordered by content.
  const key = (items: readonly ProposalItem[]) => items.map(savedShape)
    .sort((x, y) => (x[3] as number) - (y[3] as number) || (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1))
    .map(r => JSON.stringify(r))
  const ka = key(a), kb = key(b)
  return ka.every((v, i) => v === kb[i])
}

// ---------------------------------------------------------------------
// Item list helpers
// ---------------------------------------------------------------------

function replaceItem(state: EditorState, item: ProposalItem): EditorState {
  return { ...state, items: state.items.map(i => (i.clientKey === item.clientKey ? item : i)) }
}
function removeItemByKey(state: EditorState, clientKey: string): EditorState {
  return { ...state, items: state.items.filter(i => i.clientKey !== clientKey) }
}
function addItem(state: EditorState, item: ProposalItem): EditorState {
  return { ...state, items: [...state.items, item] }
}
function nextSortOrder(items: ProposalItem[]): number {
  return items.length ? Math.max(...items.map(i => i.sort_order)) + 1 : 0
}
function genClientKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

// ---------------------------------------------------------------------
// Action handlers
// ---------------------------------------------------------------------

function handleAddRow(state: EditorState): EditorState {
  const item: ProposalItem = {
    clientKey: `new:${genClientKey()}`, op: 'create', post_id: null, expected_updated_at: null,
    sort_order: nextSortOrder(state.items),
    post_code: '', post_name: '', shift_filter: 'DS', command_role: null, days_active: [...WEEKDAYS],
    post_type: 'permanent', area_id: null, area_name: null,
    ds_start: null, ds_end: null, ns_start: null, ns_end: null, note: null,
  }
  return addItem(state, item)
}

/** A post holds hours only for the shift it works, so setting the shift drops the other shift's pair. */
function clearOtherShiftHours<T extends Partial<EditableProposalFields>>(patch: T): T {
  if (patch.shift_filter === 'DS') return { ...patch, ns_start: null, ns_end: null }
  if (patch.shift_filter === 'NS') return { ...patch, ds_start: null, ds_end: null }
  return patch
}

/**
 * A live row keys its `clientKey` on the live post's `id` (a create row has
 * no post_id, so its clientKey is whatever it was minted with). editRow /
 * setArea both funnel through here.
 *
 * - No item yet, live row found: build a fresh `op:'update'` item seeded
 *   with the FULL live field set, then apply the patch on top. If the
 *   patched result is identical to the live snapshot (the patch was a
 *   no-op, or it undid a prior edit in one step), no item is added.
 * - Existing `create` item: patch merges directly onto it — there is no
 *   live baseline to revert against, so it never drops out on its own
 *   (removeRow is the only way to delete a create row).
 * - Existing `update`/`deactivate` item: patch merges onto the item's own
 *   current full field set (still full — merging a partial patch onto an
 *   already-full snapshot keeps it full). An `update` item that lands back
 *   on the live values is dropped (edit-then-revert); a `deactivate` item
 *   never auto-reverts this way — only removeRow cancels a deactivation.
 * - A `reactivate` item never drops out either, and keeps the post's code and
 *   no command role whatever the patch says.
 */
function handleEditRow(
  state: EditorState, live: LivePost[], clientKey: string, rawPatch: Partial<EditableProposalFields>,
): EditorState {
  const patch = clearOtherShiftHours(rawPatch)
  const existing = state.items.find(i => i.clientKey === clientKey)
  const liveP = live.find(p => p.id === clientKey)

  if (existing) {
    const mergedFields = { ...itemFieldSnapshot(existing), ...patch }
    if (existing.op === 'update' && liveP && fieldsEqual(mergedFields, liveFieldSnapshot(liveP))) {
      return removeItemByKey(state, clientKey)
    }
    const merged: ProposalItem = { ...existing, ...mergedFields }
    return replaceItem(state, existing.op === 'reactivate' ? { ...merged, post_code: existing.post_code, command_role: null } : merged)
  }

  if (!liveP) {
    throw new Error(`editRow: unknown clientKey "${clientKey}" — no live post and no existing item for it.`)
  }
  // A deactivated post has no row unless it is coming back: a late commit from a removed row must not file an update of it.
  if (!liveP.is_active) return state
  const base = liveFieldSnapshot(liveP)
  const mergedFields = { ...base, ...patch }
  if (fieldsEqual(mergedFields, base)) return state // patch didn't actually change anything vs. live

  const newItem: ProposalItem = {
    clientKey: liveP.id, op: 'update', post_id: liveP.id, expected_updated_at: liveP.updated_at,
    sort_order: liveP.display_order, ...mergedFields,
  }
  return addItem(state, newItem)
}

/** A new post per key with the same fields: no command role (one per site), no note, the next free code. A post being
 *  deactivated is not copied. */
function handleDuplicate(state: EditorState, live: LivePost[], keys: string[], newKeys: string[]): EditorState {
  const taken = [...live.map(p => p.post_code), ...state.items.map(i => i.post_code ?? '')]
  return keys.reduce((next, key, n) => {
    const item = state.items.find(i => i.clientKey === key) ?? null
    const liveP = live.find(p => p.id === key) ?? null
    if (item?.op === 'deactivate' || (!item && !liveP)) return next
    const fields = item ? itemToFields(item, liveP) : liveFieldSnapshot(liveP!)
    const post_code = nextPostCode(fields.post_code, taken)
    taken.push(post_code)
    return addItem(next, clearOtherShiftHours({
      ...fields, post_code, command_role: null, note: null,
      clientKey: newKeys[n], op: 'create' as const, post_id: null, expected_updated_at: null, sort_order: nextSortOrder(next.items),
    }))
  }, state)
}

/** The same change on every ticked row; a post being deactivated is left alone. */
function handleBulkEdit(state: EditorState, live: LivePost[], keys: string[], patch: Partial<EditableProposalFields>): EditorState {
  return keys.reduce((next, key) => (next.items.find(i => i.clientKey === key)?.op === 'deactivate' ? next : handleEditRow(next, live, key, patch)), state)
}

/** New rows are removed; existing posts are marked for deactivation with the one reason. A post coming back is left as it is. */
function handleBulkDeactivate(state: EditorState, live: LivePost[], keys: string[], note: string): EditorState {
  return keys.reduce((next, key) => {
    const item = next.items.find(i => i.clientKey === key)
    if (item?.op === 'create') return removeItemByKey(next, key)
    if (item?.op === 'deactivate' || item?.op === 'reactivate' || !live.some(p => p.id === key)) return next
    return handleMarkDeactivate(next, live, key, note)
  }, state)
}

/** A `create` row disappears entirely; an `update` or `deactivate` row
 *  reverts to its live values by simply dropping its item — with no item for
 *  that post_id, the post is unchanged on the live table again. */
function handleRemoveRow(state: EditorState, clientKey: string): EditorState {
  return removeItemByKey(state, clientKey)
}

/** The ONLY path that produces an `op:'deactivate'` item. Requires a
 *  non-blank note (whitespace-only counts as blank) and a real live post —
 *  a create row can't be "deactivated", it's just removed. */
function handleMarkDeactivate(state: EditorState, live: LivePost[], clientKey: string, note: string): EditorState {
  if (!note || note.trim() === '') {
    throw new Error('A note is required to deactivate a post.')
  }
  const liveP = live.find(p => p.id === clientKey)
  if (!liveP) {
    throw new Error(`markDeactivate: "${clientKey}" is not a live post.`)
  }
  const existing = state.items.find(i => i.clientKey === clientKey)
  const item: ProposalItem = {
    clientKey: liveP.id, op: 'deactivate', post_id: liveP.id, expected_updated_at: liveP.updated_at,
    sort_order: existing?.sort_order ?? liveP.display_order,
    ...liveFieldSnapshot(liveP), note,
  }
  return existing ? replaceItem(state, item) : addItem(state, item)
}

/** The only path that produces an `op:'reactivate'` item: a deactivated post, with its own stored fields and no command role.
 *  It replaces a change filed before the post was deactivated (it has no row). Removing the row puts the post back with the
 *  deactivated posts. */
function handleReactivate(state: EditorState, live: LivePost[], postId: string): EditorState {
  const post = live.find(p => p.id === postId)
  const existing = state.items.find(i => i.post_id === postId)
  if (!post || post.is_active || existing?.op === 'reactivate') return state
  const item: ProposalItem = {
    clientKey: post.id, op: 'reactivate', post_id: post.id, expected_updated_at: post.updated_at,
    sort_order: existing?.sort_order ?? post.display_order, ...liveFieldSnapshot(post), command_role: null,
  }
  return existing ? replaceItem(state, item) : addItem(state, item)
}

/** Shared by `seed` and `pasteAccept`: both append at the end of the current
 *  items list — which, since existing `create` items are already in that
 *  list, always lands the new rows after them — renumbering `sort_order` to
 *  continue the existing sequence so the grid orders deterministically.
 *  Seed and paste key a row by its code, so a key already in the list gets a suffix: two rows sharing one are edited as one. */
function appendItems(state: EditorState, incoming: ProposalItem[]): EditorState {
  let next = nextSortOrder(state.items)
  const used = new Set(state.items.map(i => i.clientKey))
  const added = incoming.map(i => {
    let clientKey = i.clientKey
    for (let n = 2; used.has(clientKey); n++) clientKey = `${i.clientKey}#${n}`
    used.add(clientKey)
    return { ...i, clientKey, sort_order: next++ }
  })
  return { ...state, items: [...state.items, ...added] }
}

function handleLoadProposal(proposal: Proposal): EditorState {
  return { items: [...proposal.items], dirty: false }
}

/** What a row would write, without its place in the list or the version it was captured against. */
function contentKey(item: ProposalItem): string {
  const [op, postId, , , ...fields] = savedShape(item, 0)
  return JSON.stringify([op, postId, ...fields])
}

/** True while the live post still shows what the approved update or reactivation wrote (mirrors apply_post_proposal's trims, "null = unchanged" and area rules).
 *  Anything else means the post was changed after the approval. */
function stillAsWritten(written: ProposalItem, post: LivePost): boolean {
  if (written.op === 'deactivate') return false // an approved deactivation leaves no active post
  const wrote = itemFieldSnapshot(written)
  const now = liveFieldSnapshot(post)
  // An area typed by name got its id from the approval, so only the name can be compared.
  const typedArea = wrote.area_id === null ? (wrote.area_name ?? '').trim().toLowerCase() : ''
  if (typedArea && (now.area_name ?? '').trim().toLowerCase() !== typedArea) return false
  const tidy = (f: EditableProposalFields): EditableProposalFields => ({
    ...f, post_code: f.post_code?.trim() ?? null, post_name: f.post_name?.trim() ?? null,
    ds_start: normTime(f.ds_start), ds_end: normTime(f.ds_end), ns_start: normTime(f.ns_start), ns_end: normTime(f.ns_end),
  })
  return fieldsEqual(tidy({
    ...wrote,
    post_code: wrote.post_code ?? now.post_code, post_name: wrote.post_name ?? now.post_name, shift_filter: wrote.shift_filter ?? now.shift_filter,
    days_active: wrote.days_active ?? now.days_active, post_type: wrote.post_type ?? now.post_type,
    area_id: typedArea ? now.area_id : wrote.area_id, area_name: now.area_name,
  }), tidy(now))
}

/** Unsaved work on a returning post, as a change to the post now that it is back: only the edited fields, over the post's current
 *  ones (a reactivation carries no command role, so the post keeps its own). `written` is the approved version of the row; without
 *  one, every difference from the post counts as an edit and the row keeps its old version. Nothing to change means no row. */
function editsAsUpdate(item: ProposalItem, written: ProposalItem | undefined, post: LivePost): ProposalItem[] {
  const mine = itemFieldSnapshot(item), now = liveFieldSnapshot(post)
  const wrote = written ? itemFieldSnapshot(written) : { ...now, command_role: mine.command_role }
  const edited = new Set(EDITABLE_KEYS.filter(k => {
    if (k === 'days_active') return !arraysEqual(mine.days_active, wrote.days_active)
    if (k === 'ds_start' || k === 'ds_end' || k === 'ns_start' || k === 'ns_end') return normTime(mine[k]) !== normTime(wrote[k])
    return mine[k] !== wrote[k]
  }))
  // An area is its id and its name together.
  if (edited.has('area_id') || edited.has('area_name')) edited.add('area_id').add('area_name')
  const fields: EditableProposalFields = { ...now, ...Object.fromEntries([...edited].map(k => [k, mine[k]])) }
  if (fieldsEqual(fields, now)) return []
  return [{ ...item, ...fields, op: 'update', expected_updated_at: written && stillAsWritten(written, post) ? post.updated_at : item.expected_updated_at }]
}

/**
 * The open request was approved or rejected while the editor held it. Nothing unsaved: start clean. Unsaved rows are
 * kept as the start of a new request. After a rejection the live posts did not move, so every row stands. After an
 * approval, a row still equal to what the request held is live now and goes; a change to a post that is no longer
 * active goes; a reactivation of a post that is active now keeps only what was edited since (without an approved version of
 * the row: what differs from the post), as a change to that post; and a row on a post the approval itself wrote takes that
 * post's new version, unless the post has been changed since (then it keeps the old one, so a later approval is refused
 * instead of overwriting that change).
 * `closedItems` = the request's rows as last saved or loaded.
 */
function handleRequestClosed(
  state: EditorState, live: LivePost[], closedItems: ProposalItem[], rejected: boolean,
): EditorState {
  if (!state.dirty) return initialEditorState
  let items = state.items
  if (!rejected) {
    const applied = new Set(closedItems.map(contentKey))
    const writtenByPost = new Map(closedItems.map(i => [i.post_id, i]))
    const liveById = new Map(live.map(p => [p.id, p]))
    items = items.flatMap(item => {
      if (applied.has(contentKey(item))) return []
      if (!item.post_id) return [item]
      const post = liveById.get(item.post_id)
      const written = writtenByPost.get(item.post_id)
      if (item.op === 'reactivate' && post?.is_active) return editsAsUpdate(item, written?.op === 'reactivate' ? written : undefined, post)
      // A reactivation needs its post still inactive; every other change needs it active.
      if (!post || post.is_active === (item.op === 'reactivate')) return []
      return [written && stillAsWritten(written, post) ? { ...item, expected_updated_at: post.updated_at } : item]
    })
  }
  return items.length ? { items, dirty: true } : initialEditorState
}

// ---------------------------------------------------------------------
// The reducer
// ---------------------------------------------------------------------

/**
 * `live` is passed alongside `state`/`action` rather than folded into the
 * state itself (state stays exactly `{ items, dirty }`, per spec) — the
 * component wires this up as
 * `useReducer((s, a) => editorReducer(s, a, live), initialEditorState)`,
 * closing over the page's `live` prop, which is stable data, not editor
 * state.
 */
export function editorReducer(state: EditorState, action: EditorAction, live: LivePost[]): EditorState {
  switch (action.type) {
    case 'addRow':
      return { ...handleAddRow(state), dirty: true }
    case 'editRow':
      return { ...handleEditRow(state, live, action.clientKey, action.patch), dirty: true }
    case 'removeRow':
      return { ...handleRemoveRow(state, action.clientKey), dirty: true }
    case 'duplicate':
      return { ...handleDuplicate(state, live, action.keys, action.newKeys), dirty: true }
    case 'bulkEdit':
      return { ...handleBulkEdit(state, live, action.keys, action.patch), dirty: true }
    case 'bulkDeactivate':
      return { ...handleBulkDeactivate(state, live, action.keys, action.note), dirty: true }
    case 'markDeactivate':
      return { ...handleMarkDeactivate(state, live, action.clientKey, action.note), dirty: true }
    case 'reactivate':
      return { ...handleReactivate(state, live, action.postId), dirty: true }
    case 'seed':
      return { ...appendItems(state, action.items), dirty: true }
    case 'pasteAccept':
      return { ...appendItems(state, action.items), dirty: true }
    case 'setArea':
      return { ...handleEditRow(state, live, action.clientKey, { area_id: action.areaId, area_name: action.areaName }), dirty: true }
    case 'savedItems':
      return { items: action.items, dirty: false }
    case 'loadProposal':
      return handleLoadProposal(action.proposal)
    case 'requestClosed':
      return handleRequestClosed(state, live, action.closedItems, action.rejected)
  }
}
