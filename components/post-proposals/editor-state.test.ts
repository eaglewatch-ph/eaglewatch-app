// components/post-proposals/editor-state.test.ts — no DOM usage, runs under
// the `node` vitest project (see vitest.config.ts).
import { describe, it, expect } from 'vitest'
import { applyItemsToPosts } from '@/lib/post-proposals/apply-preview'
import type { LivePost, Proposal, ProposalItem } from '@/lib/post-proposals/types'
import { editorActions, editorReducer, initialEditorState, sameSavedContent, type EditorAction, type EditorState } from './editor-state'

const live = (o: Partial<LivePost>): LivePost => ({
  id: 'p1', post_code: 'P1', post_name: 'Lobby', display_order: 10, shift_filter: 'DS', command_role: null,
  days_active: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'], post_type: 'permanent',
  is_active: true, updated_at: 't0', area_id: null, ds_start: null, ds_end: null, ns_start: null, ns_end: null, ...o,
})

const item = (o: Partial<ProposalItem>): ProposalItem => ({
  clientKey: 'k', op: 'create', post_id: null, expected_updated_at: null, sort_order: 0,
  post_code: 'X', post_name: 'X', shift_filter: 'DS', command_role: null,
  days_active: ['monday'], post_type: 'permanent', area_id: null, area_name: null,
  ds_start: null, ds_end: null, ns_start: null, ns_end: null, note: null, ...o,
})

function dispatch(state: EditorState, live: LivePost[], action: EditorAction): EditorState {
  return editorReducer(state, action, live)
}

describe('editorReducer', () => {
  // The database's unique code rule counts deactivated posts, so a copy taking one is refused at approval.
  it('duplicate takes the next code no post of the site holds, deactivated ones included, without the command role', () => {
    const posts = [live({ id: 'p6', post_code: 'DS-6', command_role: 'dc' }), live({ id: 'p7', post_code: 'DS-7', is_active: false })]
    const once = dispatch(initialEditorState, posts, editorActions.duplicate(['p6']))
    const twice = dispatch(once, posts, editorActions.duplicate(['p6']))
    expect(twice.items.map(i => [i.op, i.post_code, i.command_role])).toEqual([['create', 'DS-8', null], ['create', 'DS-9', null]])
  })

  // A new row cannot be deactivated (there is no post yet): the bulk action must remove it, not throw or file it.
  it('bulk deactivate removes new rows and deactivates existing posts with the one reason', () => {
    const posts = [live({ id: 'p1' }), live({ id: 'p2', post_code: 'P2' })]
    const added = dispatch(initialEditorState, posts, editorActions.addRow())
    const state = dispatch(added, posts, editorActions.bulkDeactivate(['p1', 'p2', added.items[0].clientKey], 'Closed'))
    expect(state.items.map(i => [i.post_id, i.op, i.note])).toEqual([['p1', 'deactivate', 'Closed'], ['p2', 'deactivate', 'Closed']])
  })

  // The hidden pair would still be saved and applied to the post.
  it('a shift change clears the other shift hours', () => {
    const p1 = live({ id: 'p1', shift_filter: 'BOTH', ds_start: '07:00', ds_end: '19:00', ns_start: '19:00', ns_end: '07:00' })
    const toNs = dispatch(initialEditorState, [p1], editorActions.editRow('p1', { shift_filter: 'NS' }))
    expect(toNs.items[0]).toMatchObject({ ds_start: null, ds_end: null, ns_start: '19:00', ns_end: '07:00' })
    const toDs = dispatch(initialEditorState, [p1], editorActions.editRow('p1', { shift_filter: 'DS' }))
    expect(toDs.items[0]).toMatchObject({ ds_start: '07:00', ds_end: '19:00', ns_start: null, ns_end: null })
  })

  // -------------------------------------------------------------------
  // THE CRITICAL RULE
  // -------------------------------------------------------------------
  it('an update item built from editing only post_name still carries the five unconditional fields (command_role, ds_start, ds_end, ns_start, ns_end) from the live post', () => {
    const p1 = live({ id: 'p1', post_name: 'Lobby', command_role: 'dc', ds_start: '07:00', ds_end: '19:00', ns_start: null, ns_end: null, updated_at: 'v1' })
    let state = dispatch(initialEditorState, [p1], editorActions.editRow('p1', { post_name: 'Main Lobby' }))

    const built = state.items.find(i => i.clientKey === 'p1')!
    expect(built.op).toBe('update')
    expect(built.post_name).toBe('Main Lobby')
    // The five unconditional fields round-trip from live even though only post_name was edited.
    expect(built.command_role).toBe('dc')
    expect(built.ds_start).toBe('07:00')
    expect(built.ds_end).toBe('19:00')
    expect(built.ns_start).toBeNull()
    expect(built.ns_end).toBeNull()
    expect(built.expected_updated_at).toBe('v1')
    // The five COALESCE'd fields also carry through (correctness, not required by the DB).
    expect(built.post_code).toBe('P1')
    expect(built.shift_filter).toBe('DS')
    expect(built.post_type).toBe('permanent')
    expect(built.days_active).toEqual(p1.days_active)

    // And the proof that matters: applying the item does NOT blank the live post's
    // command_role/duty windows — this is exactly the bug the round-trip invariant prevents.
    const after = applyItemsToPosts([p1], state.items)
    expect(after[0].command_role).toBe('dc')
    expect(after[0].ds_start).toBe('07:00')
    expect(after[0].ds_end).toBe('19:00')
    expect(after[0].post_name).toBe('Main Lobby')
  })

  // -------------------------------------------------------------------
  // Edit-then-revert
  // -------------------------------------------------------------------
  it('edit-then-revert (editing every field back to its live value) drops the item entirely', () => {
    const p1 = live({ id: 'p1', post_name: 'Lobby', command_role: 'dc', ds_start: '07:00', ds_end: '19:00' })
    let state = dispatch(initialEditorState, [p1], editorActions.editRow('p1', { post_name: 'Renamed' }))
    expect(state.items).toHaveLength(1)

    state = dispatch(state, [p1], editorActions.editRow('p1', { post_name: 'Lobby' }))
    expect(state.items).toHaveLength(0)

    const after = applyItemsToPosts([p1], state.items)
    expect(after[0]).toMatchObject({ post_name: 'Lobby', command_role: 'dc', ds_start: '07:00', ds_end: '19:00' })
  })

  it('a patch that never differs from the live value never creates an item in the first place', () => {
    const p1 = live({ id: 'p1', post_name: 'Lobby' })
    const state = dispatch(initialEditorState, [p1], editorActions.editRow('p1', { post_name: 'Lobby' }))
    expect(state.items).toHaveLength(0)
  })

  it('editing a create row toward and then away from arbitrary values never drops it (no live baseline)', () => {
    let state = dispatch(initialEditorState, [], editorActions.addRow())
    const key = state.items[0].clientKey
    state = dispatch(state, [], editorActions.editRow(key, { post_name: 'Gate' }))
    state = dispatch(state, [], editorActions.editRow(key, { post_name: '' }))
    expect(state.items).toHaveLength(1)
    expect(state.items[0].op).toBe('create')
  })

  // -------------------------------------------------------------------
  // markDeactivate
  // -------------------------------------------------------------------
  it('markDeactivate requires a non-blank note — whitespace-only counts as blank', () => {
    const p1 = live({ id: 'p1' })
    expect(() => editorReducer(initialEditorState, { type: 'markDeactivate', clientKey: 'p1', note: '' }, [p1])).toThrow()
    expect(() => editorReducer(initialEditorState, { type: 'markDeactivate', clientKey: 'p1', note: '   ' }, [p1])).toThrow()
  })

  it('markDeactivate is the only path that produces an op:deactivate item, and carries the full field set + expected_updated_at', () => {
    const p1 = live({ id: 'p1', command_role: 'adc', ds_start: '06:00', ds_end: '18:00', updated_at: 'v7' })
    const state = dispatch(initialEditorState, [p1], editorActions.markDeactivate('p1', 'Post merged into P2'))
    const built = state.items.find(i => i.clientKey === 'p1')!
    expect(built.op).toBe('deactivate')
    expect(built.note).toBe('Post merged into P2')
    expect(built.expected_updated_at).toBe('v7')
    expect(built.command_role).toBe('adc')
    expect(built.ds_start).toBe('06:00')

    const after = applyItemsToPosts([p1], state.items)
    expect(after[0].is_active).toBe(false)
  })

  it('markDeactivate throws for a clientKey that is not a live post', () => {
    expect(() => editorReducer(initialEditorState, { type: 'markDeactivate', clientKey: 'ghost', note: 'x' }, [])).toThrow()
  })

  // -------------------------------------------------------------------
  // removeRow
  // -------------------------------------------------------------------
  it('removeRow deletes a create row entirely', () => {
    let state = dispatch(initialEditorState, [], editorActions.addRow())
    const key = state.items[0].clientKey
    state = dispatch(state, [], editorActions.removeRow(key))
    expect(state.items).toHaveLength(0)
  })

  it('removeRow on an update row reverts it to the live values (drops the item)', () => {
    const p1 = live({ id: 'p1', post_name: 'Lobby' })
    let state = dispatch(initialEditorState, [p1], editorActions.editRow('p1', { post_name: 'Renamed' }))
    expect(state.items).toHaveLength(1)
    state = dispatch(state, [p1], editorActions.removeRow('p1'))
    expect(state.items).toHaveLength(0)
    const after = applyItemsToPosts([p1], state.items)
    expect(after[0].post_name).toBe('Lobby')
  })

  it('removeRow cancels a deactivation', () => {
    const p1 = live({ id: 'p1' })
    let state = dispatch(initialEditorState, [p1], editorActions.markDeactivate('p1', 'temp'))
    state = dispatch(state, [p1], editorActions.removeRow('p1'))
    expect(state.items).toHaveLength(0)
    const after = applyItemsToPosts([p1], state.items)
    expect(after[0].is_active).toBe(true)
  })

  // -------------------------------------------------------------------
  // addRow / seed / pasteAccept ordering
  // -------------------------------------------------------------------
  it('addRow appends a blank create item', () => {
    const state = dispatch(initialEditorState, [], editorActions.addRow())
    expect(state.items).toHaveLength(1)
    expect(state.items[0]).toMatchObject({ op: 'create', post_id: null, post_code: '', post_name: '' })
  })

  it('seed appends seeded items after existing creates rather than replacing them', () => {
    let state = dispatch(initialEditorState, [], editorActions.addRow())
    const manualKey = state.items[0].clientKey
    const seeded = [item({ clientKey: 'seed:DS-01', post_code: 'DS-01' }), item({ clientKey: 'seed:DS-02', post_code: 'DS-02' })]
    state = dispatch(state, [], editorActions.seed(seeded))
    expect(state.items).toHaveLength(3)
    expect(state.items[0].clientKey).toBe(manualKey) // the manual create row is untouched, still first
    expect(state.items.slice(1).map(i => i.clientKey)).toEqual(['seed:DS-01', 'seed:DS-02'])
  })

  // Seed keys rows by code, so appending a second time gave two rows one key: editing or ticking one acted on both.
  it('appending the same seed twice keeps every row key unique', () => {
    const seeded = [item({ clientKey: 'seed:DS-01', post_code: 'DS-01' })]
    const once = dispatch(initialEditorState, [], editorActions.seed(seeded))
    const twice = dispatch(once, [], editorActions.seed(seeded))
    const edited = dispatch(twice, [], editorActions.editRow(twice.items[1].clientKey, { post_name: 'Second' }))
    expect(edited.items.map(i => i.post_name)).toEqual(['X', 'Second'])
  })

  it('pasteAccept appends parsed paste rows', () => {
    const pasted = [item({ clientKey: 'paste:1:P9', post_code: 'P9' })]
    const state = dispatch(initialEditorState, [], editorActions.pasteAccept(pasted))
    expect(state.items.map(i => i.clientKey)).toEqual(['paste:1:P9'])
  })

  // -------------------------------------------------------------------
  // setArea
  // -------------------------------------------------------------------
  it('setArea on a live row produces an update item carrying area_id/area_name plus the unconditional fields', () => {
    const p1 = live({ id: 'p1', command_role: 'dc', ds_start: '07:00', ds_end: '19:00', area_id: null })
    const state = dispatch(initialEditorState, [p1], editorActions.setArea('p1', 'area-9', 'North Wing'))
    const built = state.items.find(i => i.clientKey === 'p1')!
    expect(built.area_id).toBe('area-9')
    expect(built.area_name).toBe('North Wing')
    expect(built.command_role).toBe('dc')
    expect(built.ds_start).toBe('07:00')
  })

  it('setArea back to the live area reverts (drops the item)', () => {
    const p1 = live({ id: 'p1', area_id: 'area-1', area_name: 'South' })
    let state = dispatch(initialEditorState, [p1], editorActions.setArea('p1', 'area-9', 'North'))
    state = dispatch(state, [p1], editorActions.setArea('p1', 'area-1', 'South'))
    expect(state.items).toHaveLength(0)
  })

  // -------------------------------------------------------------------
  // loadProposal / dirty
  // -------------------------------------------------------------------
  it('dirty starts false and becomes true on any mutation', () => {
    expect(initialEditorState.dirty).toBe(false)
    const state = dispatch(initialEditorState, [], editorActions.addRow())
    expect(state.dirty).toBe(true)
  })

  it('loadProposal hydrates items and resets dirty to false', () => {
    const proposal: Proposal = {
      id: 'prop1', detachment_id: 'd1', template_name: null, status: 'draft', proposed_by: 'u1',
      submitted_at: null, reviewed_by: null, reviewed_at: null, reject_reason: null, idof_entry_id: null,
      applied_at: null, enable_dar: false, created_at: 't', updated_at: 't',
      items: [item({ clientKey: 'a' }), item({ clientKey: 'b' })],
    }
    let state = dispatch(initialEditorState, [], editorActions.addRow())
    expect(state.dirty).toBe(true)
    state = dispatch(state, [], editorActions.loadProposal(proposal))
    expect(state.dirty).toBe(false)
    expect(state.items.map(i => i.clientKey)).toEqual(['a', 'b'])
  })

  it('editRow throws for a clientKey with neither an existing item nor a matching live post', () => {
    expect(() => editorReducer(initialEditorState, { type: 'editRow', clientKey: 'ghost', patch: { post_name: 'X' } }, [])).toThrow()
  })

  it('a mixed scenario (one create, one update, one deactivate) produces the intended after-table', () => {
    const p1 = live({ id: 'p1', post_code: 'P1' })
    const p2 = live({ id: 'p2', post_code: 'P2' })
    let state = dispatch(initialEditorState, [p1, p2], editorActions.addRow())
    const newKey = state.items[0].clientKey
    state = dispatch(state, [p1, p2], editorActions.editRow(newKey, { post_code: 'P3', post_name: 'New Post', shift_filter: 'BOTH', days_active: ['monday'] }))
    state = dispatch(state, [p1, p2], editorActions.editRow('p1', { post_name: 'Renamed Lobby' }))
    state = dispatch(state, [p1, p2], editorActions.markDeactivate('p2', 'Store closed a wing'))

    const after = applyItemsToPosts([p1, p2], state.items)
    expect(after.map(p => [p.post_code, p.is_active, p.post_name]).sort()).toEqual(
      [['P1', true, 'Renamed Lobby'], ['P2', false, 'Lobby'], ['P3', true, 'New Post']].sort(),
    )
  })
})

// Catches: a refreshed draft whose days_active is [] (clear the live post's days) adopted as the user's own save of null (keep them): SQL COALESCE treats them differently.
describe('sameSavedContent', () => {
  // The column is nullable (text[]) and a row read back from the database can carry null although the TS type says Weekday[].
  const NULL_DAYS = null as unknown as ProposalItem['days_active']
  it('days_active null and [] are different saved content; equal values are equal', () => {
    expect(sameSavedContent([item({ days_active: NULL_DAYS })], [item({ days_active: [] })])).toBe(false)
    expect(sameSavedContent([item({ days_active: NULL_DAYS })], [item({ days_active: NULL_DAYS })])).toBe(true)
    expect(sameSavedContent([item({ days_active: [] })], [item({ days_active: [] })])).toBe(true)
  })
})

// Catches: rows that an approval already made live being offered again as unsaved changes (a second copy of a new post),
// kept changes carrying the pre-approval post version (every later submit refused), or a rejection dropping work.
describe('requestClosed', () => {
  const closed = [
    item({ clientKey: 'srv-1', op: 'update', post_id: 'p1', expected_updated_at: 't0', post_name: 'Approved name', ds_start: '07:00:00', ds_end: '19:00:00' }),
    item({ clientKey: 'srv-2', post_code: 'NEW', sort_order: 1 }),
    item({ clientKey: 'srv-3', op: 'update', post_id: 'p2', expected_updated_at: 't0', post_name: 'Also approved', sort_order: 2 }),
    item({ clientKey: 'srv-4', op: 'deactivate', post_id: 'p3', expected_updated_at: 't0', note: 'closed', sort_order: 3 }),
  ]
  const dirty: EditorState = {
    dirty: true,
    items: [
      { ...closed[0], ds_start: '07:00', ds_end: '19:00' },
      { ...closed[1], clientKey: 'new:abc' },
      { ...closed[2], post_name: 'Edited since' },
      { ...closed[3], note: 'edited note' },
      item({ clientKey: 'new:def', post_code: 'LATER', sort_order: 4 }),
    ],
  }
  // p2 as the approval left it.
  const written = live({ id: 'p2', updated_at: 't1', post_code: 'X', post_name: 'Also approved', days_active: ['monday'] })
  const after = [live({ id: 'p1', updated_at: 't1' }), written, live({ id: 'p3', updated_at: 't1', is_active: false })]

  it('approved: drops what is live now and what points at a gone post, and re-versions the kept change', () => {
    const state = dispatch(dirty, after, editorActions.requestClosed(closed, false))
    expect(state.dirty).toBe(true)
    expect(state.items.map(i => [i.clientKey, i.expected_updated_at])).toEqual([['srv-3', 't1'], ['new:def', null]])
  })

  // Catches: a kept row taking the version of a later edit by someone else, so approving it silently overwrites that edit.
  it('approved: a post changed again after the approval keeps the old version', () => {
    const changed = after.map(p => (p.id === 'p2' ? { ...p, post_name: 'Changed by someone else', updated_at: 't2' } : p))
    const state = dispatch(dirty, changed, editorActions.requestClosed(closed, false))
    expect(state.items.map(i => [i.clientKey, i.expected_updated_at])).toEqual([['srv-3', 't0'], ['new:def', null]])
  })

  it('rejected: the live posts did not move, so every row stays as it is', () => {
    expect(dispatch(dirty, after, editorActions.requestClosed(closed, true))).toEqual(dirty)
  })

  it('approved with nothing left over is a clean editor, not an empty unsaved one', () => {
    expect(dispatch({ items: [...closed], dirty: true }, after, editorActions.requestClosed(closed, false))).toEqual(initialEditorState)
  })
})

describe('editorReducer: a post brought back', () => {
  const posts = [live({ id: 'old', is_active: false, command_role: 'dc', updated_at: 'v1' }), live({ id: 'p2', post_code: 'P2' })]
  const back = dispatch(initialEditorState, posts, editorActions.reactivate('old'))

  // Catches: the old command role or another code being sent (refused by the database), or removing the row leaving an item behind.
  it('files the stored post without a role, keeps its code, and Remove returns to nothing', () => {
    const edited = dispatch(back, posts, editorActions.editRow('old', { post_name: 'Gate', post_code: 'NEW', command_role: 'dc' }))
    expect(edited.items).toMatchObject([{ op: 'reactivate', post_id: 'old', expected_updated_at: 'v1', post_code: 'P1', post_name: 'Gate', command_role: null }])
    expect(dispatch(edited, posts, editorActions.removeRow('old')).items).toEqual([])
  })

  // Catches: the bulk action filing a deactivation of a post that is already deactivated.
  it('bulk deactivate leaves it as a reactivation', () => {
    const state = dispatch(back, posts, editorActions.bulkDeactivate(['old', 'p2'], 'Closed'))
    expect(state.items.map(i => [i.post_id, i.op])).toEqual([['old', 'reactivate'], ['p2', 'deactivate']])
  })

  // Catches: an unsaved reactivation thrown away because its post is not active, or kept after the post is already back.
  it('survives a closed request only while the post is still deactivated', () => {
    const closed = editorActions.requestClosed([], false)
    expect(dispatch(back, posts, closed).items).toHaveLength(1)
    expect(dispatch(back, posts.map(p => ({ ...p, is_active: true })), closed)).toEqual(initialEditorState)
  })

  // Catches: a change saved before the post was deactivated blocking Reactivate, so the draft cannot be fixed.
  it('replaces a stale change to a deactivated post with a reactivation at its current version', () => {
    for (const op of ['update', 'deactivate'] as const) {
      const stale = item({ clientKey: 'old', op, post_id: 'old', expected_updated_at: 'v0', post_name: 'Stale', command_role: 'dc', note: 'closed', sort_order: 7 })
      const state = dispatch({ items: [stale], dirty: false }, posts, editorActions.reactivate('old'))
      expect(state.items).toMatchObject([{ clientKey: 'old', op: 'reactivate', expected_updated_at: 'v1', post_name: 'Lobby', command_role: null, note: null, sort_order: 7 }])
    }
  })

  // Catches: unsaved work on a returning post thrown away when the saved request is approved elsewhere, a role cleared by
  // the change that carries it over, or a later edit by someone else overwritten.
  it('keeps unsaved edits as a change to the approved post, and drops an unedited row', () => {
    const edited = dispatch(back, posts, editorActions.editRow('old', { post_name: 'Gate' }))
    const closed = editorActions.requestClosed(back.items, false)
    const approved = posts.map(p => (p.id === 'old' ? { ...p, is_active: true, command_role: null, updated_at: 'v2' } : p))
    expect(dispatch(edited, approved, closed).items).toMatchObject([{ op: 'update', post_id: 'old', expected_updated_at: 'v2', post_name: 'Gate', command_role: null }])
    expect(dispatch({ ...back, dirty: true }, approved, closed)).toEqual(initialEditorState)

    const changedSince = approved.map(p => (p.id === 'old' ? { ...p, command_role: 'dc' as const, updated_at: 'v3' } : p))
    expect(dispatch(edited, changedSince, closed).items).toMatchObject([{ op: 'update', expected_updated_at: 'v1', post_name: 'Gate', command_role: 'dc' }])
  })

  // Catches: unsaved edits thrown away when the same post was brought back from another tab, so the closed request never held this
  // row; or the change that keeps them clearing the post's role or passing as current over the other tab's write.
  it('keeps unsaved edits when the closed request had no reactivation of the post', () => {
    const edited = dispatch(back, posts, editorActions.editRow('old', { post_name: 'Gate' }))
    const approved = posts.map(p => (p.id === 'old' ? { ...p, is_active: true, command_role: 'adc' as const, updated_at: 'v2' } : p))
    expect(dispatch(edited, approved, editorActions.requestClosed([], false)).items)
      .toMatchObject([{ op: 'update', post_id: 'old', expected_updated_at: 'v1', post_name: 'Gate', command_role: 'adc' }])
  })

  // Catches: an edit to a text field read as a time ("08:00" and "08:00:00" are different names) and dropped as unchanged.
  it('keeps a name edit that looks like a time', () => {
    const named = posts.map(p => (p.id === 'old' ? { ...p, post_name: '08:00' } : p))
    const saved = dispatch(initialEditorState, named, editorActions.reactivate('old'))
    const edited = dispatch(saved, named, editorActions.editRow('old', { post_name: '08:00:00' }))
    const approved = named.map(p => (p.id === 'old' ? { ...p, is_active: true, command_role: null, updated_at: 'v2' } : p))
    expect(dispatch(edited, approved, editorActions.requestClosed(saved.items, false)).items)
      .toMatchObject([{ op: 'update', post_name: '08:00:00', expected_updated_at: 'v2' }])
  })
})
