// components/post-proposals/ProposalEditor.tsx — the proposal editor shell.
//
// RSC boundary: this file's props (`ProposalEditorProps`) are plain data
// only — live posts, IDOF rows, areas, duty windows, the proposal (or null),
// a mode string, todayStr, two ids, and the latest-rejected proposal. No
// function crosses from the Server Component page into this file. Every
// server action (saveProposalDraft / submitProposal / applyProposalChanges /
// withdrawProposal / reopenFromRejected) is imported and called directly from here.
//
// Performance at Eton's 134 rows: `evaluateGate` and `validateProposal` each
// run ONCE per state change (memoised below), never per row. `useEditorRows`
// additionally reuses the same row object across renders for every row whose
// underlying live post / proposal item reference didn't change, so
// React.memo on ProposalRow/ProposalCard actually skips re-rendering the
// other 133 rows when one is edited.
'use client'

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useUrlParams } from '@/lib/use-url-params'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, failedText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { moveDetachmentPost } from '@/app/dashboard/admin/clients/detachments/[id]/posts/actions'
import type { DetachmentArea, DetachmentDutyWindows } from '@/lib/detachment-areas/types'
import type { IdofEntry } from '@/types/master-lists'
import type { LivePost, Proposal, ProposalItem } from '@/lib/post-proposals/types'
import { liveFieldSnapshot, type EditableProposalFields } from '@/lib/post-proposals/fields'
import { describeCell, evaluateGate } from '@/lib/post-proposals/gate'
import { DAR_ON_NO_POSTS_TEXT, leavesDarWithoutPosts } from '@/lib/post-proposals/dar-posts'
import { deactivatedPostCodes, validateProposal } from '@/lib/post-proposals/validate'
import { hasPermanentAuthorisation, permanentAuthorisation } from '@/lib/post-proposals/compare'
import { draftToMatchIdof } from '@/lib/post-proposals/match'
import { saveProposalDraft, submitProposal, applyProposalChanges, withdrawProposal, reopenFromRejected } from '@/lib/post-proposals/actions'
import {
  editorActions, editorReducer, initialEditorState, itemToFields, sameSavedContent,
  type EditorAction, type EditorState,
} from './editor-state'
import { ProposalStatusPill } from './ProposalStatusPill'
import { ReconciliationCounter } from './ReconciliationCounter'
import { ProposalRow } from './ProposalRow'
import { SelectBox } from './PostSelectBox'
import { PostBulkBar } from './PostBulkBar'
import { ProposalCard } from './ProposalCard'
import { SeedFromIdofDialog } from './SeedFromIdofDialog'
import { PasteDialog } from './PasteDialog'
import { CloneFromDetachmentDialog } from './CloneFromDetachmentDialog'
import { TemplateMenu } from './TemplateMenu'
import { ApplyChangesDialog } from './ApplyChangesDialog'
import { DeactivatedPosts } from './DeactivatedPosts'

const SAVED_NOT_SUBMITTED_TEXT = 'Your changes were saved, but the proposal has not been submitted yet. Press Submit for approval again to submit it.'
const SAVED_NOT_APPLIED_TEXT = 'Your changes were saved, but they are not live yet. Press Apply changes again.'
const DRAFT_ARRIVED_WHILE_EDITING_TEXT = 'A draft for this site was saved while you were editing. Your changes are still on screen but cannot be saved over it: copy what you need, then reload the page.'
const DECIDED_WHILE_EDITING_TEXT = 'This request was approved or rejected while you were editing. Your unsaved changes are still here but are no longer part of a request. Check them, then save them as a new draft.'

export type EditorRow = {
  clientKey: string
  kind: 'live' | 'create' | 'update' | 'deactivate' | 'reactivate'
  fields: EditableProposalFields
  livePost: LivePost | null
  item: ProposalItem | null
}

export type ProposalEditorProps = {
  live: LivePost[]
  idofs: IdofEntry[]
  areas: DetachmentArea[]
  dutyWindows: DetachmentDutyWindows
  proposal: Proposal | null
  mode: 'admin' | 'supervisor'
  todayStr: string
  detachmentId: string
  detachmentName: string
  latestRejected: Proposal | null
  /** The server could not read the open or rejected request: a null prop then says nothing about either. */
  requestReadFailed?: boolean
  /** The signed-in user's id. A lost-response recovery adopts a FIRST save's draft only when this user proposed it; without it, never. */
  currentUserId?: string
  /** An admin who may edit clients: existing posts get Move up / down (the server action checks this itself). */
  canReorder?: boolean
  /** An admin who may edit clients applies changes at once instead of submitting a request (the server action checks this itself). */
  canApply?: boolean
  /** DAR is on at this site. */
  darOn?: boolean
}

/** Builds the merged live+proposal row list, reusing the previous render's
 *  row object whenever the row's (livePost, item) pair is reference-equal to
 *  last time — see the file header. Existing posts sort by their live
 *  display_order; new (`create`) rows sort by insertion order after them. */
function useEditorRows(live: LivePost[], items: ProposalItem[]): EditorRow[] {
  const cacheRef = useRef<Map<string, EditorRow>>(new Map())
  return useMemo(() => {
    const itemByPostId = new Map<string, ProposalItem>()
    for (const i of items) if (i.post_id) itemByPostId.set(i.post_id, i)
    const prev = cacheRef.current
    const next = new Map<string, EditorRow>()
    const existingRows: EditorRow[] = []
    const createRows: EditorRow[] = []

    for (const p of live) {
      const item = itemByPostId.get(p.id) ?? null
      // A deactivated post has a row only while the request brings it back.
      if (!p.is_active && item?.op !== 'reactivate') continue
      const prevRow = prev.get(p.id)
      const fields = () => (!item ? liveFieldSnapshot(p) : item.op === 'reactivate' ? { ...itemToFields(item, p), post_code: p.post_code } : itemToFields(item, p))
      const row: EditorRow = (prevRow && prevRow.livePost === p && prevRow.item === item)
        ? prevRow
        : { clientKey: p.id, kind: item ? item.op : 'live', fields: fields(), livePost: p, item }
      next.set(p.id, row)
      existingRows.push(row)
    }
    for (const i of items) {
      if (i.op !== 'create') continue
      const prevRow = prev.get(i.clientKey)
      const row: EditorRow = (prevRow && prevRow.item === i)
        ? prevRow
        : { clientKey: i.clientKey, kind: 'create', fields: itemToFields(i, null), livePost: null, item: i }
      next.set(i.clientKey, row)
      createRows.push(row)
    }

    cacheRef.current = next
    existingRows.sort((a, b) => a.livePost!.display_order - b.livePost!.display_order)
    createRows.sort((a, b) => a.item!.sort_order - b.item!.sort_order)
    return [...existingRows, ...createRows]
  }, [live, items])
}

export function ProposalEditor(props: ProposalEditorProps) {
  const { live, idofs, areas, dutyWindows, mode, todayStr, detachmentId, detachmentName, latestRejected, currentUserId, canReorder, darOn = false } = props
  const applies = mode === 'admin' && !!props.canApply
  const safeRefresh = useSafeRefresh()

  const [state, dispatch] = useReducer(
    (s: EditorState, a: EditorAction) => editorReducer(s, a, live),
    props.proposal,
    (p): EditorState => (p ? { items: [...p.items], dirty: false } : initialEditorState),
  )

  // The open proposal's identity, kept in sync with the `proposal` prop AND
  // with saveProposalDraft's response (the only place a brand-new id gets
  // minted). This — not `props.proposal` directly — is what save/submit/
  // withdraw send as detachmentId/proposalId/expectedUpdatedAt.
  const [proposalMeta, setProposalMeta] = useState<{
    id: string | null; status: Proposal['status'] | null; updatedAt: string | null; idofEntryId: string | null
  }>(() => (props.proposal
    ? { id: props.proposal.id, status: props.proposal.status, updatedAt: props.proposal.updated_at, idofEntryId: props.proposal.idof_entry_id }
    : { id: null, status: null, updatedAt: null, idofEntryId: null }))

  // `?match=idof` (the Posts vs IDOF tab's "Draft to match" link, admin-only)
  // auto-seeds a fresh draft with draftToMatchIdof's proposal the moment the
  // editor mounts on a clean slate — no open proposal, no local edits yet,
  // and a live post table to draft against. `seededRef` makes this a
  // once-only effect despite `live`/`idofs`/`todayStr` all being stable
  // references that could otherwise re-fire it every render; the URL is then
  // stripped SHALLOW via useUrlParams (the server never reads `match` — see
  // CLAUDE.md's shallow-params rule) so a refresh or a Save doesn't re-seed.
  //
  // If a proposal is ALREADY open for this site (proposalMeta.id !== null),
  // there's nothing to seed — draftToMatchIdof would fork a second proposal
  // and the DB's one-open-per-detachment constraint would reject the save
  // anyway. Still strip `match` (the link that got them here is stale the
  // moment they land) and explain why with the 'already-open' banner, rather
  // than silently doing nothing.
  const searchParams = useSearchParams()
  const { writeParams } = useUrlParams()
  const seededRef = useRef(false)
  const [matchBanner, setMatchBanner] = useState<
    | { kind: 'drafted'; summary: string[] }
    | { kind: 'no-idof' }
    | { kind: 'already-open' }
    | { kind: 'dirty' }
    | { kind: 'no-posts' }
    | null
  >(null)
  useEffect(() => {
    if (seededRef.current) return
    if (mode !== 'admin') return
    if (searchParams.get('match') !== 'idof') return
    // Unlike the checks below, these two used to be a silent `return` — the
    // stale `match=idof` param stayed in the URL and nothing told the admin
    // why nothing happened. Both now behave like every other outcome here:
    // mark seeded, explain, and strip the param.
    if (state.dirty) {
      seededRef.current = true
      setMatchBanner({ kind: 'dirty' })
      writeParams(sp => sp.delete('match'), { shallow: true })
      return
    }
    if (live.length === 0) {
      seededRef.current = true
      setMatchBanner({ kind: 'no-posts' })
      writeParams(sp => sp.delete('match'), { shallow: true })
      return
    }
    seededRef.current = true
    if (proposalMeta.id !== null) {
      setMatchBanner({ kind: 'already-open' })
      writeParams(sp => sp.delete('match'), { shallow: true })
      return
    }
    // Mirrors duty-utils.ts's hasLiveRequirement ("rows that net to zero
    // across the whole week = no requirement") but scoped to permanent posts
    // only, matching what draftToMatchIdof drafts against. With no permanent
    // IDOF in force at todayStr, permanentAuthorisation is all zeros and the
    // draft would read as "deactivate every permanent post" — never seed
    // that; show the distinct no-IDOF banner instead.
    const auth = permanentAuthorisation(idofs, todayStr)
    const hasPermanentRequirement = hasPermanentAuthorisation(auth)
    if (hasPermanentRequirement) {
      const draft = draftToMatchIdof(live, idofs, todayStr)
      if (draft.items.length) dispatch(editorActions.seed(draft.items))
      setMatchBanner({ kind: 'drafted', summary: draft.summary })
    } else {
      setMatchBanner({ kind: 'no-idof' })
    }
    writeParams(sp => sp.delete('match'), { shallow: true })
  }, [searchParams, writeParams, mode, proposalMeta.id, state.dirty, live, idofs, todayStr])

  // Picks up a proposal swap that happens without a remount — e.g. after
  // reopenFromRejected + the refresh turns `proposal` from null into a
  // freshly created draft. useReducer's lazy initializer only runs on mount,
  // so this effect is what actually loads the new items into the reducer.
  const lastProposalId = useRef<string | null>(props.proposal?.id ?? null)
  const reopenPendingId = useRef<string | null>(null)
  // The draft id the effect saw while rows were unsaved (not adopted): lets a reopen answer that comes AFTER the draft release its lock too.
  const draftSeenWhileDirtyId = useRef<string | null>(null)
  // The saves in flight or whose call REJECTED (the write may have committed, the response was lost): exactly the items sent and the draft id they were sent for
  // (null = a first save). A save is added when it starts and removed when the server answers it with an error; an ok save, or a refresh reconciled against one,
  // clears them all. So a retry made before the refresh arrives cannot erase the earlier, possibly committed, attempt. A refreshed draft that EQUALS one of them
  // is the user's own save (#2898, #2908), the only case where its version/id may be adopted over unsaved edits.
  // ruledOut: a reconciled earlier attempt on the same version proves this one did not commit; it stays listed (its error is still reported) but never matches a refreshed draft.
  type SaveAttempt = { items: ProposalItem[]; proposalId: string | null; ruledOut?: boolean }
  const attemptsRef = useRef<SaveAttempt[]>([])
  // The error text a Submit's (or Apply's) save step showed: when the refresh then proves that save landed, the draft is saved but went no further, and the note must say so.
  const saveErrorRef = useRef<{ shown: string; savedNote: string } | null>(null)
  // The last `proposal` prop, to tell "the request was closed" (non-null -> null) from "there never was one in the props".
  const shownProposalRef = useRef(props.proposal)
  // The held request's rows as last saved or loaded: saveProposalDraft does not revalidate the posts page, so a prop can be behind.
  const requestItemsRef = useRef<ProposalItem[]>(props.proposal?.items ?? [])
  // Counts closed requests: an action answering after its request was closed must not put the dead id or status back.
  const closedCountRef = useRef(0)
  useEffect(() => {
    // Change nothing, the last shown request included, so a later good read that says "none" still closes it.
    if (props.requestReadFailed && !props.proposal) return
    const incomingId = props.proposal?.id ?? null
    const previous = shownProposalRef.current
    shownProposalRef.current = props.proposal
    // getOpenProposal returns only drafts and submitted requests: the one being held going away means it was approved or rejected.
    if (previous && !props.proposal && previous.id === lastProposalId.current) {
      const closed = editorActions.requestClosed(requestItemsRef.current, latestRejected?.id === previous.id)
      const keptRows = editorReducer(state, closed, live).items.length > 0
      dispatch(closed)
      closedCountRef.current++
      lastProposalId.current = null
      reopenPendingId.current = null
      draftSeenWhileDirtyId.current = null
      attemptsRef.current = []
      saveErrorRef.current = null
      requestItemsRef.current = []
      setProposalMeta({ id: null, status: null, updatedAt: null, idofEntryId: null })
      setMatchBanner(null)
      setActionError(keptRows ? DECIDED_WHILE_EDITING_TEXT : null)
      return
    }
    // Not under unsaved rows: they were made on the older revision, and must not pass for edits of this one once it is approved.
    if (props.proposal && incomingId === lastProposalId.current && !state.dirty) requestItemsRef.current = props.proposal.items
    // An empty attempt proves nothing (any empty draft equals it), so it never reconciles. A FIRST save's draft is adopted only when this user proposed it:
    // two admins can draft identical rows, and adopting the other's draft would let the next save overwrite it.
    const attempt = props.proposal && props.proposal.status === 'draft' ? attemptsRef.current.find(a => !a.ruledOut && a.items.length > 0
      && a.proposalId === lastProposalId.current && (a.proposalId !== null || (!!currentUserId && props.proposal!.proposed_by === currentUserId))
      && sameSavedContent(a.items, props.proposal!.items)) : undefined
    if (props.proposal && state.dirty && attempt && (incomingId === lastProposalId.current
      ? attempt.proposalId !== null && props.proposal.updated_at !== proposalMeta.updatedAt
      : attempt.proposalId === null)) {
      // Our own committed save came back: adopt its version (and, for a first save, its id) and keep what was typed since as unsaved edits on top of it.
      const p = props.proposal
      // The attempts equal to the reconciled draft are settled, and so are the OLDER ones for this draft: they were sent against the same version, so once a later one is
      // confirmed they cannot have committed and must not match a foreign draft later. A NEWER one (a retry with more rows) stays so it can still report its failure, but it was sent against the same version, so it is ruled out of matching too.
      const settledTo = attemptsRef.current.findLastIndex(a => a.proposalId === attempt.proposalId && sameSavedContent(a.items, p.items))
      attemptsRef.current = attemptsRef.current.filter((a, i) => a.proposalId !== attempt.proposalId || i > settledTo)
      for (const a of attemptsRef.current) if (a.proposalId === attempt.proposalId) a.ruledOut = true
      const saveErr = saveErrorRef.current
      saveErrorRef.current = null
      // The "Save failed, retry" note is stale: the save did land and nothing newer is unsaved. After a Submit's or Apply's save step it becomes "saved, but ...".
      if (sameSavedContent(state.items, p.items)) setActionError(cur => (cur !== null && cur === saveErr?.shown ? saveErr.savedNote : null))
      lastProposalId.current = p.id
      requestItemsRef.current = p.items
      setProposalMeta({ id: p.id, status: p.status, updatedAt: p.updated_at, idofEntryId: p.idof_entry_id })
      if (sameSavedContent(state.items, p.items)) dispatch(editorActions.loadProposal(p))
      if (reopenPendingId.current === p.id) { reopenPendingId.current = null; setBusy(null) }
      return
    }
    if (incomingId === lastProposalId.current) {
      // Same proposal identity — status/idof-link/timestamp can still change
      // server-side (e.g. an admin linked an IDOF) without the item set
      // changing, so keep those three in sync without touching editor state.
      if (props.proposal && !state.dirty) {
        const p = props.proposal
        dispatch(editorActions.loadProposal(p))
        setProposalMeta(m => (m.status === p.status && m.updatedAt === p.updated_at && m.idofEntryId === p.idof_entry_id)
          ? m
          : { ...m, status: p.status, updatedAt: p.updated_at, idofEntryId: p.idof_entry_id })
      }
      return
    }
    if (props.proposal && state.dirty) {
      // Rows edited since a rejected save / reopen (its response was lost, the write landed) must not be wiped by the draft that arrives late, and its id must not be
      // adopted: a save with it would overwrite a draft the user never saw. Keep the rows and the old identity, so the next save is still a first save and the server's
      // "a proposal already exists" guard answers it; say so now rather than at that save.
      setActionError(DRAFT_ARRIVED_WHILE_EDITING_TEXT)
      draftSeenWhileDirtyId.current = props.proposal.id
      // A reopen waiting on this draft is answered too: nothing more is coming, so its lock ends here.
      if (reopenPendingId.current === props.proposal.id) { reopenPendingId.current = null; setBusy(null) }
      return
    }
    lastProposalId.current = incomingId
    if (props.proposal) {
      requestItemsRef.current = props.proposal.items
      dispatch(editorActions.loadProposal(props.proposal))
      setProposalMeta({
        id: props.proposal.id, status: props.proposal.status,
        updatedAt: props.proposal.updated_at, idofEntryId: props.proposal.idof_entry_id,
      })
      if (reopenPendingId.current === props.proposal.id) { reopenPendingId.current = null; setBusy(null) }
    }
  }, [props.proposal, props.requestReadFailed])

  const rows = useEditorRows(live, state.items)

  const gate = useMemo(
    () => evaluateGate({ live, items: state.items, idofs, todayStr, idofLinked: !!proposalMeta.idofEntryId }),
    [live, state.items, idofs, todayStr, proposalMeta.idofEntryId],
  )
  const status = proposalMeta.status
  // A save on a submitted request is always refused, for an admin too.
  const readOnly = status === 'submitted' || (mode === 'supervisor' && status === 'approved')

  const issues = useMemo(() => validateProposal(live, state.items, { canBringBack: !readOnly }), [live, state.items, readOnly])

  const [seedOpen, setSeedOpen] = useState(false)
  const [pasteOpen, setPasteOpen] = useState(false)
  const [cloneKind, setCloneKind] = useState<'detachment' | 'template' | null>(null)
  const [templateOpen, setTemplateOpen] = useState(false)
  const [busy, setBusy] = useState<'save' | 'submit' | 'apply' | 'withdraw' | 'reopen' | 'move' | null>(null)
  const [applyOpen, setApplyOpen] = useState(false)
  // An apply was refused and the saved draft is no longer the one on screen: nothing more may be changed until the page is reloaded.
  const [reloadNeeded, setReloadNeeded] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  const currentCodes = useMemo(() => rows.map(r => r.fields.post_code).filter(Boolean), [rows])
  const retiredCodes = useMemo(() => deactivatedPostCodes(live, state.items), [live, state.items])
  // Seeding steps over every deactivated post's code, one coming back too: seeding in place of the draft removes that row.
  const seedTakenCodes = useMemo(() => deactivatedPostCodes(live, state.items.filter(i => i.op !== 'reactivate')), [live, state.items])
  // Deactivated posts the request does not bring back. One holding an older change is listed too: that change has no row.
  const deactivated = useMemo(() => {
    const comingBack = new Set(state.items.flatMap(i => (i.op === 'reactivate' ? [i.post_id] : [])))
    return live.filter(p => !p.is_active && !comingBack.has(p.id)).sort((a, b) => a.display_order - b.display_order)
  }, [live, state.items])

  function handleAddRow() {
    dispatch(editorActions.addRow())
  }

  function handleSeedAccept(items: ProposalItem[], seedMode: 'replace' | 'append') {
    if (seedMode === 'replace') {
      for (const it of state.items) dispatch(editorActions.removeRow(it.clientKey))
    }
    dispatch(editorActions.seed(items))
  }

  // The first new row of a duplicate, or a post brought back, is scrolled to and ringed once it is on screen. An object, so
  // bringing the same post back a second time scrolls again.
  const [newRow, setNewRow] = useState<{ key: string } | null>(null)
  useEffect(() => { if (newRow) scrollToRow(newRow.key) }, [newRow])
  const duplicateRows = useCallback((keys: string[]) => {
    const action = editorActions.duplicate(keys)
    dispatch(action)
    setNewRow(action.newKeys[0] ? { key: action.newKeys[0] } : null)
  }, [])
  const reactivatePost = (postId: string) => {
    dispatch(editorActions.reactivate(postId))
    setNewRow({ key: postId })
  }
  const duplicateRow = useCallback((key: string) => duplicateRows([key]), [duplicateRows])

  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  const toggleRow = useCallback((key: string) => setSelected(prev => {
    const next = new Set(prev)
    if (!next.delete(key)) next.add(key)
    return next
  }), [])
  // Read through the rows on screen, so a key whose row is gone drops out of the selection.
  const selectedRows = useMemo(() => rows.filter(r => selected.has(r.clientKey)), [rows, selected])
  const selectedKeys = selectedRows.map(r => r.clientKey)
  // Who "Use site hours" changes: a temporary post keeps its own, a deactivation is left alone, and no hours of its own means nothing to drop.
  const siteHoursKeys = selectedRows.filter(r => r.kind !== 'deactivate' && r.fields.post_type !== 'temporary'
    && !!(r.fields.ds_start || r.fields.ds_end || r.fields.ns_start || r.fields.ns_end)).map(r => r.clientKey)
  const allSelected = rows.length > 0 && selectedRows.length === rows.length
  const toggleAll = () => setSelected(new Set(allSelected ? [] : rows.map(r => r.clientKey)))
  const clearSelection = () => setSelected(new Set())

  function handlePasteAccept(items: ProposalItem[]) {
    dispatch(editorActions.pasteAccept(items))
  }

  // Each catch below: a server-action call that REJECTS (dropped connection, deploy, signed-out 401) must not escape the handler, or the page falls to the error screen
  // with the busy flag stuck (h34). The write may have landed, so show the fixed note, unlock, and re-read once (never after a signed-out rejection: a session-less refresh redirects to /login).

  // The server answered this save with an error. A definite one (a conflict) did not commit, so only that attempt leaves the list (an earlier rejected one may still
  // have); an unconfirmed one (the action lost its database answer) may have, so it stays for the refresh to match. Returns false when a refresh already
  // reconciled it (the effect cleared the list): the error is then stale and must not be shown.
  function settleAttempt(attempt: SaveAttempt, unconfirmed: boolean | undefined): boolean {
    const live = attemptsRef.current.includes(attempt)
    if (!unconfirmed) attemptsRef.current = attemptsRef.current.filter(a => a !== attempt)
    return live
  }

  // True when the request was closed while an action was in flight: its answer is about a request that no longer exists.
  async function closedMeanwhile(closedBefore: number): Promise<boolean> {
    if (closedCountRef.current === closedBefore) return false
    if (noteServerReached()) await safeRefresh()
    setBusy(null)
    return true
  }

  async function handleSaveDraft() {
    setActionError(null)
    saveErrorRef.current = null
    setBusy('save')
    const closedBefore = closedCountRef.current
    const attempt: SaveAttempt = { items: state.items, proposalId: proposalMeta.id }
    attemptsRef.current = [...attemptsRef.current, attempt]
    try {
      const res = await saveProposalDraft({
        detachmentId, proposalId: proposalMeta.id, expectedUpdatedAt: proposalMeta.updatedAt, items: state.items,
      })
      if (await closedMeanwhile(closedBefore)) return
      if (!res.ok) {
        // The server answered, and a returned error revalidated nothing: run the recovery refresh an earlier rejected call may owe (see handleSubmit), or this unconfirmed
        // save itself (it may have committed, and the editor still holds the old id/version).
        const refreshOwed = noteServerReached()
        if (refreshOwed || res.unconfirmed) await safeRefresh()
        const stale = !settleAttempt(attempt, res.unconfirmed)
        setBusy(null)
        if (!stale) setActionError(res.error)
        return
      }
      setBusy(null)
      attemptsRef.current = []
      setProposalMeta(m => ({ ...m, id: res.data.proposalId, status: m.status ?? 'draft', updatedAt: res.data.updatedAt }))
      requestItemsRef.current = state.items
      dispatch({ type: 'savedItems', items: state.items })
      lastProposalId.current = res.data.proposalId
      toast.success('Draft saved.')
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'post-proposals:save')
      setActionError(actionFailureText(e, maybeDoneText('Save', 'saved')))
      setBusy(null)
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    }
  }

  async function handleSubmit() {
    setActionError(null)
    setBusy('submit')
    // Which step a rejection came from: only a rejected submit call may say the proposal might already be submitted.
    let submitting = false
    const closedBefore = closedCountRef.current
    const attempt: SaveAttempt = { items: state.items, proposalId: proposalMeta.id }
    attemptsRef.current = [...attemptsRef.current, attempt]
    try {
      const saveRes = await saveProposalDraft({
        detachmentId, proposalId: proposalMeta.id, expectedUpdatedAt: proposalMeta.updatedAt, items: state.items,
      })
      if (await closedMeanwhile(closedBefore)) return
      if (!saveRes.ok) {
        const saveRefreshOwed = noteServerReached() // see handleSaveDraft
        if (saveRefreshOwed || saveRes.unconfirmed) await safeRefresh()
        const stale = !settleAttempt(attempt, saveRes.unconfirmed)
        setBusy(null)
        // A refresh already reconciled THIS save: the draft is saved, but submitting by id alone could send a newer revision the user never saw, so they press Submit again.
        if (stale) { setActionError(SAVED_NOT_SUBMITTED_TEXT); return }
        saveErrorRef.current = { shown: saveRes.error, savedNote: SAVED_NOT_SUBMITTED_TEXT }
        setActionError(saveRes.error)
        return
      }
      attemptsRef.current = []
      requestItemsRef.current = state.items
      dispatch({ type: 'savedItems', items: state.items })
      lastProposalId.current = saveRes.data.proposalId
      setProposalMeta(m => ({ ...m, id: saveRes.data.proposalId, status: 'draft', updatedAt: saveRes.data.updatedAt }))
      submitting = true
      const subRes = await submitProposal(saveRes.data.proposalId)
      if (await closedMeanwhile(closedBefore)) return
      // The server answered. An ok submit already revalidated the posts / queue routes (actions.ts), so that re-render is the repaint: no second refresh
      // (h21). A returned error revalidated nothing, so it runs the recovery refresh an earlier rejected call may owe.
      const refreshOwed = noteServerReached()
      if (!subRes.ok) { if (refreshOwed) await safeRefresh(); setBusy(null); setActionError(subRes.error); return }
      setProposalMeta(m => ({ ...m, status: 'submitted' }))
      toast.success('Submitted for approval.')
      setBusy(null)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'post-proposals:submit')
      const shown = actionFailureText(e, submitting
        ? maybeDoneText('Submit', 'submitted')
        : `${failedText('Submit')} Your draft may already be saved, but it has not been submitted yet.`)
      // A rejected save step: if the refresh then proves the save landed, the note must turn into "saved, not submitted" rather than vanish.
      if (!submitting) saveErrorRef.current = { shown, savedNote: SAVED_NOT_SUBMITTED_TEXT }
      setActionError(shown)
      setBusy(null)
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    }
  }

  async function handleApply(choice: { idofEntryId: string | null; enableDar: boolean }) {
    setApplyOpen(false)
    setActionError(null)
    saveErrorRef.current = null
    setBusy('apply')
    const closedBefore = closedCountRef.current
    const sent = state.items
    const attempt: SaveAttempt = { items: sent, proposalId: proposalMeta.id }
    attemptsRef.current = [...attemptsRef.current, attempt]
    try {
      const res = await applyProposalChanges({
        detachmentId, proposalId: proposalMeta.id, expectedUpdatedAt: proposalMeta.updatedAt, items: sent, ...choice,
      })
      // Refused before anything was saved: the same as a failed Save draft.
      if (!res.ok && !('current' in res)) {
        if (await closedMeanwhile(closedBefore)) return
        const refreshOwed = noteServerReached() // see handleSaveDraft
        if (refreshOwed || res.unconfirmed) await safeRefresh()
        const stale = !settleAttempt(attempt, res.unconfirmed)
        setBusy(null)
        // A refresh already reconciled this save: the draft is saved, but nothing was applied.
        if (stale) { setActionError(SAVED_NOT_APPLIED_TEXT); return }
        saveErrorRef.current = { shown: res.error, savedNote: SAVED_NOT_APPLIED_TEXT }
        setActionError(res.error)
        return
      }
      // The changes were saved and the server revalidated this page, so no refresh of our own (h21).
      noteServerReached()
      attemptsRef.current = []
      setBusy(null)
      if (res.ok) {
        // The request is approved and gone, and these rows are live now.
        requestItemsRef.current = []
        lastProposalId.current = null
        draftSeenWhileDirtyId.current = null
        dispatch({ type: 'savedItems', items: [] })
        setProposalMeta({ id: null, status: null, updatedAt: null, idofEntryId: null })
        setSelected(new Set())
        setMatchBanner(null)
        setActionError(null)
        toast.success('Changes applied. The posts are live.')
        return
      }
      requestItemsRef.current = sent
      dispatch({ type: 'savedItems', items: sent })
      setActionError(res.error)
      const { current, pending } = res
      if (!current) { setReloadNeeded(true); return }
      lastProposalId.current = current.proposalId
      setProposalMeta(m => ({ ...m, id: current.proposalId, status: pending ? 'submitted' : 'draft', updatedAt: current.updatedAt }))
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'post-proposals:apply')
      const shown = actionFailureText(e, maybeDoneText('Apply', 'applied'))
      // If the refresh then proves that only the save landed, the note must turn into "saved, not live" rather than vanish.
      saveErrorRef.current = { shown, savedNote: SAVED_NOT_APPLIED_TEXT }
      setActionError(shown)
      setBusy(null)
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    }
  }

  async function handleWithdraw() {
    if (!proposalMeta.id) return
    setActionError(null)
    setBusy('withdraw')
    const closedBefore = closedCountRef.current
    try {
      const res = await withdrawProposal(proposalMeta.id)
      if (await closedMeanwhile(closedBefore)) return
      const refreshOwed = noteServerReached() // see handleSubmit: an ok result's revalidation is the repaint; a returned error runs the owed refresh
      if (!res.ok) { if (refreshOwed) await safeRefresh(); setBusy(null); setActionError(res.error); return }
      setProposalMeta(m => ({ ...m, status: 'draft' }))
      toast.success('Withdrawn back to draft.')
      setBusy(null)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'post-proposals:withdraw')
      setActionError(actionFailureText(e, maybeDoneText('Withdraw', 'withdrawn')))
      setBusy(null)
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    }
  }

  async function handleReopenFromRejected() {
    setActionError(null)
    setBusy('reopen')
    try {
      const res = await reopenFromRejected(detachmentId)
      const refreshOwed = noteServerReached() // see handleSubmit
      if (!res.ok) { if (refreshOwed) await safeRefresh(); setBusy(null); setActionError(res.error); return }
      reopenPendingId.current = res.data.proposalId
      // Rows changed to fit the site's current posts: tell the filer, one toast listing them.
      if (res.data.changes.length) toast.message('Reopened with changes', { description: <ul className="list-disc pl-4">{res.data.changes.map(change => <li key={change}>{change}</li>)}</ul>, duration: 15000 })
      // Stay locked until the editor is showing the returned draft (the identity-change effect unlocks it), so edits made on the old editor are not wiped when it lands.
      // Only while this reopen is still the pending one: the effect may already have unlocked it, and the busy flag then belongs to a newer action.
      if (reopenPendingId.current === res.data.proposalId && (lastProposalId.current === res.data.proposalId || draftSeenWhileDirtyId.current === res.data.proposalId)) { reopenPendingId.current = null; setBusy(null) }
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'post-proposals:reopen')
      setActionError(actionFailureText(e, maybeDoneText('Reopen', 'reopened')))
      setBusy(null)
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    }
  }

  // A move is written at once, not through the request: the neighbours swap places and the page re-renders.
  const handleMove = useCallback(async (postId: string, direction: 'up' | 'down') => {
    setActionError(null)
    setBusy('move')
    // Also a toast: the note at the top of the editor is off screen from a row far down a long list.
    const failed = (message: string) => { setActionError(message); toast.error(message) }
    try {
      const res = await moveDetachmentPost(postId, direction)
      const refreshOwed = noteServerReached() // see handleSubmit
      if (res.error) { if (refreshOwed) await safeRefresh(); setBusy(null); failed(res.error); return }
      setBusy(null)
    } catch (e) {
      if (isNextRedirect(e)) return // navigating away
      addBreadcrumbLazy('action.rejected', 'detachments:move-post')
      failed(actionFailureText(e, maybeDoneText('Move', 'moved')))
      setBusy(null)
      if (!isSignedOutRejection(e)) void safeRefresh()
    }
  }, [safeRefresh])

  function handleCloneSaved(saved: { proposalId: string; updatedAt: string; items: ProposalItem[] }) {
    requestItemsRef.current = saved.items
    dispatch({ type: 'savedItems', items: saved.items })
    lastProposalId.current = saved.proposalId
    setProposalMeta(m => ({ ...m, id: saved.proposalId, status: 'draft', updatedAt: saved.updatedAt }))
    toast.success('Posts added to draft.')
  }

  const controlsLocked = busy !== null || cloneKind !== null || templateOpen || reloadNeeded
  // An empty request cannot be sent (submitProposal refuses it too): say why beside the disabled button.
  const nothingToSend = state.items.length === 0
  const nothingToSendNote = nothingToSend && <span className="text-xs text-muted-foreground">Add or change a post to submit.</span>
  // Why "Apply changes" is off, in words. The DAR tick's own rule is checked in the dialog.
  const applyBlock = !applies ? null
    : nothingToSend ? 'Add or change a post to apply.'
      : issues.length > 0 ? 'Fix the issues listed below first.'
        : gate.blocking.length > 0 ? `Over the IDOF headcount: ${describeCell(gate.blocking[0])}.`
          : leavesDarWithoutPosts({ live, items: state.items, darOn, enableDar: false }) ? DAR_ON_NO_POSTS_TEXT
            : null
  const sendNote = applies ? applyBlock && <span className="text-xs text-muted-foreground">{applyBlock}</span> : nothingToSendNote

  // A move bumps both posts' updated_at, so a change waiting on either would be refused as stale. A saved draft with no rows holds none.
  const unsaved = state.dirty && (proposalMeta.id !== null || !nothingToSend)
  const requestOpen = status === 'submitted' || (proposalMeta.id !== null ? !nothingToSend : props.proposal !== null)
  const moveBlocked = props.requestReadFailed && !props.proposal ? 'Posts cannot be moved until this site\u2019s post request can be read again.'
    : unsaved ? 'Posts cannot be moved while you have unsaved changes.'
      : requestOpen ? 'Posts cannot be moved while a request is open for this site.'
        : null
  const existingCount = rows.filter(r => r.livePost).length
  /** Move props for the row at `index`; existing posts come first in `rows`, in their live order. */
  const moveProps = (row: EditorRow, index: number) => (canReorder && row.livePost?.is_active
    ? { onMove: handleMove, moveDisabled: moveBlocked !== null || controlsLocked, isFirst: index === 0, isLast: index === existingCount - 1 }
    : {})

  function scrollToRow(clientKey: string) {
    for (const id of [`prow-${clientKey}`, `pcard-${clientKey}`]) {
      const el = document.getElementById(id)
      if (el && el.offsetParent !== null) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' })
        el.classList.add('ring-2', 'ring-amber-400')
        setTimeout(() => el.classList.remove('ring-2', 'ring-amber-400'), 1500)
        return
      }
    }
  }

  return (
    <div className="space-y-4">
      {proposalMeta.id === null && latestRejected && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <span>
            Your last proposal for this site was rejected: &quot;{latestRejected.reject_reason ?? 'No reason given.'}&quot;{latestRejected.items.length > 0 && ' Start from it?'}
          </span>
          {latestRejected.items.length > 0 && (
            <Button type="button" size="sm" variant="outline" className={TAP_MD} disabled={controlsLocked} onClick={handleReopenFromRejected}>
              {busy === 'reopen' ? 'Loading…' : 'Start from rejected proposal'}
            </Button>
          )}
        </div>
      )}

      {props.requestReadFailed && !props.proposal && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted px-3 py-2 text-sm text-muted-foreground">
          <span>This site&apos;s post request could not be re-read. Your changes are still on this page.</span>
          <Button type="button" size="sm" variant="outline" className={TAP_MD} disabled={controlsLocked} onClick={() => void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })}>
            Try again
          </Button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <ProposalStatusPill status={status} />
          <span className="text-sm text-zinc-500">{detachmentName}</span>
          {mode === 'admin' && status === 'submitted' && (
            <span className="text-xs text-muted-foreground">
              {props.canApply
                ? 'Waiting for approval. Approve or reject it above, or withdraw it to make changes.'
                : 'Waiting for approval by an admin who can edit Clients. Withdraw it to make changes.'}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!readOnly && (
            <>
              <Button type="button" variant="outline" size="sm" className={TAP_MD} disabled={controlsLocked} onClick={handleSaveDraft}>
                {busy === 'save' ? 'Saving…' : 'Save draft'}
              </Button>
              {applies ? (
                <Button type="button" size="sm" className={TAP_MD} disabled={controlsLocked || applyBlock !== null} onClick={() => setApplyOpen(true)}>
                  {busy === 'apply' ? 'Applying…' : 'Apply changes'}
                </Button>
              ) : (
                <Button type="button" size="sm" className={TAP_MD} disabled={controlsLocked || issues.length > 0 || nothingToSend} onClick={handleSubmit}>
                  {busy === 'submit' ? 'Submitting…' : 'Submit for approval'}
                </Button>
              )}
              {sendNote}
            </>
          )}
          {status === 'submitted' && (
            <Button type="button" variant="outline" size="sm" className={TAP_MD} disabled={controlsLocked} onClick={handleWithdraw}>
              {busy === 'withdraw' ? 'Withdrawing…' : 'Withdraw'}
            </Button>
          )}
        </div>
      </div>

      {actionError && (
        <p className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">{actionError}</p>
      )}
      {reloadNeeded && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted px-3 py-2 text-sm text-foreground">
          <span>Reload this page before editing.</span>
          <Button type="button" size="sm" variant="outline" className={TAP_MD} onClick={() => window.location.reload()}>Reload page</Button>
        </div>
      )}

      <ReconciliationCounter gate={gate} />

      {!readOnly && (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" className={TAP_MD} disabled={controlsLocked} onClick={handleAddRow}>+ Add row</Button>
          <Button type="button" variant="outline" size="sm" className={TAP_MD} disabled={controlsLocked} onClick={() => setSeedOpen(true)}>Seed from IDOF</Button>
          <Button type="button" variant="outline" size="sm" className={TAP_MD} disabled={controlsLocked} onClick={() => setPasteOpen(true)}>Paste from spreadsheet</Button>
          <Button type="button" variant="outline" size="sm" className={TAP_MD} disabled={controlsLocked || state.dirty || (status !== null && status !== 'draft')} onClick={() => setCloneKind('detachment')}>Clone from detachment</Button>
          <TemplateMenu proposalId={proposalMeta.id} updatedAt={proposalMeta.updatedAt} detachmentId={detachmentId}
            disabled={controlsLocked || state.dirty || (status !== null && status !== 'draft')}
            onApply={() => setCloneKind('template')} onOpenChange={setTemplateOpen} />
          {state.dirty && <p className="text-xs text-zinc-500">Save your draft before cloning or using templates.</p>}
          <span className="text-xs text-zinc-500">{rows.length} post{rows.length === 1 ? '' : 's'}</span>
        </div>
      )}

      {issues.length > 0 && (
        <div className="rounded-md border border-rose-200 bg-rose-50 p-2">
          <p className="mb-1 text-xs font-medium text-rose-800">
            {issues.length} issue{issues.length === 1 ? '' : 's'} to fix before {applies ? 'applying' : 'submitting'}:
          </p>
          <ul className="space-y-0.5">
            {issues.map((iss, idx) => (
              <li key={idx}>
                {iss.clientKey ? (
                  <button type="button" onClick={() => scrollToRow(iss.clientKey as string)} className={cn('text-left text-xs text-rose-700 underline hover:text-rose-900', TAP_MD)}>
                    {iss.message}
                  </button>
                ) : (
                  <span className="text-xs text-rose-700">{iss.message}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {matchBanner && (matchBanner.kind === 'already-open' || proposalMeta.status !== 'submitted') && (
        <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          {matchBanner.kind === 'no-idof' ? (
            <p className="font-medium">No permanent IDOF in force for this site — nothing to match against.</p>
          ) : matchBanner.kind === 'already-open' ? (
            // Unlike the other two kinds this stays visible even once the open
            // proposal is submitted — a submitted proposal IS the thing this
            // banner is pointing the admin at, so hiding it on submit would
            // undo the point of showing it.
            <p className="font-medium">A proposal is already open for this site — review it below instead of drafting a new one.</p>
          ) : matchBanner.kind === 'dirty' ? (
            <p className="font-medium">You have unsaved changes — save or discard them, then use &quot;Draft a proposal to match&quot; again.</p>
          ) : matchBanner.kind === 'no-posts' ? (
            <p className="font-medium">This site has no posts yet — set up posts before drafting to match the IDOF.</p>
          ) : (
            <>
              <p className="font-medium">{`Drafted to match the IDOF — review every line before ${applies ? 'applying' : 'submitting'}.`}</p>
              {matchBanner.summary.length ? (
                <ul className="mt-1 list-disc pl-5">
                  {matchBanner.summary.map(s => <li key={s}>{s}</li>)}
                </ul>
              ) : (
                <p className="mt-1">Posts already match the IDOF — nothing to change.</p>
              )}
            </>
          )}
        </div>
      )}

      {canReorder && existingCount > 0 && moveBlocked && <p className="text-xs text-muted-foreground">{moveBlocked}</p>}

      <div className="hidden overflow-x-auto rounded-lg border border-zinc-200 md:block">
        <table className="w-full min-w-[1100px] text-sm">
          <thead className="bg-zinc-50 text-left text-xs font-medium text-zinc-500">
            <tr>
              {!readOnly && (
                <th className="px-1 py-2"><SelectBox label="Select all posts" checked={allSelected} disabled={controlsLocked} onChange={toggleAll} /></th>
              )}
              <th className="px-2 py-2">Code</th>
              <th className="px-2 py-2">Name</th>
              <th className="px-2 py-2">Shift</th>
              <th className="px-2 py-2">Type</th>
              <th className="px-2 py-2">Days</th>
              <th className="px-2 py-2">Cmd role</th>
              <th className="px-2 py-2">Area</th>
              <th className="px-2 py-2">Hours</th>
              <th className="px-2 py-2 text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <ProposalRow key={row.clientKey} {...moveProps(row, index)} row={row} areas={areas} dutyWindows={dutyWindows} readOnly={readOnly} busy={controlsLocked} dispatch={dispatch} onDuplicate={duplicateRow} selected={readOnly ? undefined : selected.has(row.clientKey)} onToggle={toggleRow} />
            ))}
          </tbody>
        </table>
      </div>

      {!readOnly && rows.length > 0 && (
        <div className="flex items-center gap-1 text-xs text-muted-foreground md:hidden">
          <SelectBox label="Select all posts" checked={allSelected} disabled={controlsLocked} onChange={toggleAll} />
          <span aria-hidden>Select all</span>
        </div>
      )}

      <ul className="space-y-2 pb-16 md:hidden">
        {rows.map((row, index) => (
          <ProposalCard key={row.clientKey} {...moveProps(row, index)} row={row} areas={areas} dutyWindows={dutyWindows} readOnly={readOnly} busy={controlsLocked} dispatch={dispatch} onDuplicate={duplicateRow} selected={readOnly ? undefined : selected.has(row.clientKey)} onToggle={toggleRow} />
        ))}
      </ul>

      <DeactivatedPosts posts={deactivated} readOnly={readOnly} busy={controlsLocked} onReactivate={reactivatePost} />

      {!readOnly && (
        <div className={cn('sticky bottom-0 border-t border-zinc-200 bg-white/95 backdrop-blur', selectedRows.length === 0 && 'md:hidden', mode === 'supervisor' ? 'bottom-[calc(4rem+env(safe-area-inset-bottom))] md:bottom-0'
          : 'pr-16 md:pr-0' /* room for the admin quick-actions button, which sits over this corner on phones */)}>
          {selectedRows.length > 0 && (
            <PostBulkBar
              count={selectedRows.length} areas={areas} disabled={controlsLocked}
              newCount={selectedRows.filter(r => r.kind === 'create').length}
              liveCount={selectedRows.filter(r => r.kind === 'live' || r.kind === 'update').length}
              backCount={selectedRows.filter(r => r.kind === 'reactivate').length}
              onDeactivate={note => { dispatch(editorActions.bulkDeactivate(selectedKeys, note)); clearSelection() }}
              onDuplicate={() => { duplicateRows(selectedKeys); clearSelection() }}
              onSetDays={days => dispatch(editorActions.bulkEdit(selectedKeys, { days_active: days }))}
              onSetArea={(area_id, area_name) => dispatch(editorActions.bulkEdit(selectedKeys, { area_id, area_name }))}
              siteHoursCount={siteHoursKeys.length}
              onUseSiteHours={() => dispatch(editorActions.bulkEdit(siteHoursKeys, { ds_start: null, ds_end: null, ns_start: null, ns_end: null }))}
              onClear={clearSelection}
            />
          )}
          <div className="flex items-center justify-end gap-2 px-3 py-2 md:hidden">
          <Button type="button" variant="outline" size="sm" className={TAP_MD} disabled={controlsLocked} onClick={handleSaveDraft}>
            {busy === 'save' ? 'Saving…' : 'Save'}
          </Button>
          {applies ? (
            <Button type="button" size="sm" className={TAP_MD} disabled={controlsLocked || applyBlock !== null} onClick={() => setApplyOpen(true)}>
              {busy === 'apply' ? 'Applying…' : 'Apply'}
            </Button>
          ) : (
            <Button type="button" size="sm" className={TAP_MD} disabled={controlsLocked || issues.length > 0 || nothingToSend} onClick={handleSubmit}>
              {busy === 'submit' ? 'Submitting…' : 'Submit'}
            </Button>
          )}
          {sendNote}
          </div>
        </div>
      )}

      {applyOpen && (
        <ApplyChangesDialog
          items={state.items} hoursChanged={gate.hoursChanged} idofs={idofs} todayStr={todayStr}
          linkedIdofId={proposalMeta.idofEntryId} detachmentId={detachmentId} proposalId={proposalMeta.id} unsaved={state.dirty}
          darOn={darOn} noPostsIfEnabled={leavesDarWithoutPosts({ live, items: state.items, darOn: false, enableDar: true })}
          onCancel={() => setApplyOpen(false)} onConfirm={handleApply}
        />
      )}
      <CloneFromDetachmentDialog open={cloneKind !== null} onOpenChange={open => { if (!open) setCloneKind(null) }}
        kind={cloneKind ?? 'detachment'} detachmentId={detachmentId}
        version={{ proposalId: proposalMeta.id, expectedUpdatedAt: proposalMeta.updatedAt }} onSaved={handleCloneSaved} />
      <SeedFromIdofDialog open={seedOpen} onOpenChange={setSeedOpen} idofs={idofs} todayStr={todayStr} takenCodes={seedTakenCodes} onAccept={handleSeedAccept} />
      <PasteDialog open={pasteOpen} onOpenChange={setPasteOpen} existingCodes={currentCodes} deactivatedCodes={retiredCodes} onAccept={handlePasteAccept} />
    </div>
  )
}
