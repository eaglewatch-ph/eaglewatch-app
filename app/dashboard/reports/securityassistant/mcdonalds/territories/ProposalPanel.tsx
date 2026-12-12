'use client'

// Admin-only proposal controls for the Territories tab: pick / create / rename / discard a draft, its status chips,
// "Rebase" for stale moves, "Remove N ineligible rows", and the Import button (the page owns the dialog).
//
// Create / rename / discard are single writes, so they keep the default revalidation (h21) and the panel paints the
// result into its own list first (`onCreated` / `onRenamed` / `onDiscarded`); selecting a proposal is a NAVIGATION to
// ?proposal= (the server reads it, h22), done by the page. Row-level edits (rebase, remove ineligible) are bursts and
// run through useProposalRows, which the page owns. A caught exception never reaches the screen (h34): fixed text +
// breadcrumb + one refresh.
import Link from 'next/link'
import { useRef, useState } from 'react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import type { ApplyCounts } from '@/lib/sa-territories/apply'
import { MCDO_TERRITORY_CLIENT, type TerritoryClientConfig } from '@/lib/sa-territories/clients'
import type { BalanceSuggestion, BalanceSuggestions } from '@/lib/sa-territories/suggest'
import type { ProposalSummary } from '@/lib/sa-territories/types'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { createProposal, discardProposal, renameProposal } from './actions'
import ApplyDialog, { type ApplyBlockers } from './ApplyDialog'
import BalanceSuggestionsList from './BalanceSuggestionsList'

const NAME_MAX = 80

export interface ProposalCounts {
  moves: number
  stale: number
  unresolved: number
  /** Moves whose target SA can no longer be picked. */
  unavailable: number
  /** Rows that propose what the store already has. */
  noChange: number
  needsReview: number
  ineligible: number
}

/** Proposed mode: the "Suggest balance" data and writes (the page owns them, the panel owns whether the list is open). */
export interface BalanceProps {
  result: BalanceSuggestions
  /** Employee id -> display name. */
  names: ReadonlyMap<string, string>
  /** Adds one suggestion to the proposal; resolves true when saved. */
  onAdd: (s: BalanceSuggestion) => Promise<boolean>
  /** Adds the given suggestions in order, stopping at the first failure. */
  onAddAll: (list: readonly BalanceSuggestion[]) => Promise<{ added: number; failed: boolean; stopped: boolean }>
}

export interface ProposalPanelProps {
  /** Which client's territories these proposals are for (new drafts are created for it; links and wording follow it). */
  client?: TerritoryClientConfig
  proposals: readonly ProposalSummary[]
  selectedId: string | null
  /** A chosen proposal is still loading: the counts and row controls belong to the previous one, so they are not shown. */
  navigating?: boolean
  counts: ProposalCounts | null
  onSelect: (id: string | null) => void
  onCreated: (proposal: ProposalSummary) => void
  onRenamed: (id: string, name: string) => void
  onDiscarded: (id: string) => void
  /** `noChange` = rebased rows that now propose the SA their store already has. */
  onRebase: () => Promise<{ rebased: number; ineligible: number; needsReview: number; noChange: number } | null>
  onRemoveIneligible: () => Promise<boolean>
  /** Removes the saved moves on stores that now need review (they can no longer be edited or applied). */
  onRemoveReview: () => Promise<boolean>
  /** Removes the rows that propose what the store already has. */
  onRemoveNoChange: () => Promise<boolean>
  /** Busy state of a whole-proposal row operation (rebase / remove), owned by the page. */
  rowsBusy: boolean
  /** Any row write in flight (a store's move, a batch step, a whole-proposal operation): the selector stays locked meanwhile. */
  writesBusy: boolean
  /** Error from a whole-proposal row operation, owned by the page. */
  rowsError: string | null
  /** Opens the import dialog (owned by the page); the button is enabled only with a selected proposal. */
  onImport?: () => void
  /** Proposed mode only; absent otherwise (no button). */
  balance?: BalanceProps | null
  /** The selected proposal was applied (or found already applied): the page drops it from its drafts. Absent = no Apply button. */
  onApplied?: (proposalId: string) => void
}

/** What the success banner remembers: the proposal is no longer selected (it is not a draft any more) by the time it shows. */
interface AppliedBanner {
  name: string
  counts: ApplyCounts
  alreadyApplied: boolean
}

const BTN = cn(TAP_ALWAYS, 'rounded border border-gray-300 bg-white px-3 text-sm text-gray-800 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50')
const INPUT = cn(TAP_SELECT_ALWAYS, 'rounded border border-gray-300 bg-white px-2 text-sm text-gray-900')

function Chip({ testId, tone, children }: { testId: string; tone: 'neutral' | 'warn'; children: React.ReactNode }) {
  return (
    <span
      data-testid={testId}
      className={cn(
        'rounded-full border px-2 py-0.5 text-xs',
        tone === 'warn' ? 'border-amber-300 bg-amber-50 text-amber-900' : 'border-gray-300 bg-gray-50 text-gray-800',
      )}
    >
      {children}
    </span>
  )
}

export default function ProposalPanel({
  proposals,
  selectedId,
  navigating = false,
  counts,
  onSelect,
  onCreated,
  onRenamed,
  onDiscarded,
  onRebase,
  onRemoveIneligible,
  onRemoveReview,
  onRemoveNoChange,
  rowsBusy,
  writesBusy,
  rowsError,
  onImport,
  balance = null,
  onApplied,
  client = MCDO_TERRITORY_CLIENT,
}: ProposalPanelProps) {
  const safeRefresh = useSafeRefresh()
  const selected = proposals.find((p) => p.id === selectedId) ?? null
  const [newName, setNewName] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [renameValue, setRenameValue] = useState('')
  const [discardOpen, setDiscardOpen] = useState(false)
  const [busy, setBusy] = useState<'create' | 'rename' | 'discard' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  // Copy link: the clipboard is optional (h11 spirit: nothing depends on it). When it is missing or refuses, the same URL is
  // shown in a read-only field, selected, to copy by hand.
  const [shareUrl, setShareUrl] = useState<string | null>(null)
  const shareRef = useRef<HTMLInputElement>(null)
  const [balanceOpen, setBalanceOpen] = useState(false)
  const [balanceBusy, setBalanceBusy] = useState(false)
  const [applyOpen, setApplyOpen] = useState(false)
  // The proposal the Apply dialog was opened for, captured at the click: a successful apply removes the proposal from the list
  // (and so `selected`) while the dialog is still closing, and the dialog must not unmount from under that.
  const [applyFor, setApplyFor] = useState<{ id: string; name: string; blockers: ApplyBlockers } | null>(null)
  const [applied, setApplied] = useState<AppliedBanner | null>(null)

  /** One write: fixed rejection text + breadcrumb + one refresh (h34); returns the payload or null. */
  const write = async <T,>(
    kind: 'create' | 'rename' | 'discard',
    verb: string,
    done: string,
    call: () => Promise<{ ok: true; data: T } | { error: string }>,
  ): Promise<T | null> => {
    setBusy(kind)
    setError(null)
    setNotice(null)
    try {
      const res = await call()
      // The server answered. An ok write revalidated the page; a returned error did not, so a refresh owed from an earlier rejection runs now.
      const reached = noteServerReached()
      if ('error' in res) {
        if (reached) void safeRefresh()
        setError(res.error)
        return null
      }
      return res.data
    } catch (e) {
      if (isNextRedirect(e)) return null
      addBreadcrumbLazy('action.rejected', `sa-territories:${kind}`)
      setError(actionFailureText(e, maybeDoneText(verb, done)))
      if (!isSignedOutRejection(e)) void safeRefresh()
      return null
    } finally {
      setBusy(null)
    }
  }

  const create = async () => {
    const name = newName.trim()
    if (name.length < 1 || name.length > NAME_MAX) return
    const data = await write('create', 'Creating the proposal', 'created', () => createProposal({ name, clientKey: client.key }))
    if (!data) return
    setNewName('')
    onCreated(data.proposal)
  }

  const rename = async () => {
    if (!selected) return
    const name = renameValue.trim()
    if (name.length < 1 || name.length > NAME_MAX) return
    const data = await write('rename', 'Renaming the proposal', 'renamed', () =>
      renameProposal({ proposalId: selected.id, name }),
    )
    if (!data) return
    setRenaming(false)
    onRenamed(data.proposalId, data.name)
  }

  const discard = async () => {
    if (!selected) return
    const data = await write('discard', 'Discarding the proposal', 'discarded', () =>
      discardProposal({ proposalId: selected.id }),
    )
    setDiscardOpen(false)
    if (!data) return
    onDiscarded(data.proposalId)
  }

  const rebase = async () => {
    setNotice(null)
    const out = await onRebase()
    if (!out) return
    const parts = [`Rebased ${out.rebased} ${out.rebased === 1 ? 'move' : 'moves'}`]
    if (out.ineligible > 0) parts.push(`${out.ineligible} on stores that are no longer eligible`)
    if (out.needsReview > 0) parts.push(`${out.needsReview} on stores that now need review`)
    if (out.noChange > 0) {
      parts.push(
        out.noChange === 1
          ? '1 now changes nothing (remove it with Remove no-change rows)'
          : `${out.noChange} now change nothing (remove them with Remove no-change rows)`,
      )
    }
    setNotice(`${parts.join('; ')}.`)
  }

  const copyLink = async () => {
    if (!selected) return
    setNotice(null)
    // Built in the click handler (never in render): the page address of this proposal.
    const url = `${window.location.origin}${client.territoriesHref}?proposal=${encodeURIComponent(selected.id)}`
    try {
      await navigator.clipboard.writeText(url)
      setShareUrl(null)
      setNotice('Link copied. Admins who can edit SA reports can open it.')
    } catch {
      setShareUrl(url)
      // Select it once it is on screen so a manual copy is one keystroke.
      setTimeout(() => shareRef.current?.select(), 0)
    }
  }

  const addAll = async () => {
    if (!balance || balanceBusy) return
    setNotice(null)
    setBalanceBusy(true)
    try {
      const out = await balance.onAddAll(balance.result.suggestions)
      setNotice(
        out.stopped
          ? `Stopped after ${out.added} of ${balance.result.suggestions.length} suggested moves because the proposal changed; nothing more was written.`
          : out.failed
          ? `Added ${out.added} of ${balance.result.suggestions.length} suggested moves; one could not be saved, so the rest were left out.`
          : `Added ${out.added} suggested ${out.added === 1 ? 'move' : 'moves'} to the proposal.`,
      )
    } finally {
      setBalanceBusy(false)
    }
  }
  const addOne = async (s: BalanceSuggestion) => {
    if (!balance || balanceBusy) return
    setNotice(null)
    setBalanceBusy(true)
    try {
      await balance.onAdd(s)
    } finally {
      setBalanceBusy(false)
    }
  }

  // The selector, Create and the row controls stay locked while ANY write is in flight, a Suggest-balance batch included:
  // a batch must not outlive the proposal it started in (R1-B1).
  const anyBusy = busy !== null || rowsBusy || writesBusy || balanceBusy
  const newNameValid = newName.trim().length >= 1 && newName.trim().length <= NAME_MAX

  return (
    <section aria-label="Proposals" data-testid="proposal-panel" className="mt-3 rounded border border-gray-200 bg-white p-3">
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col text-xs text-gray-600">
          Proposal
          <select
            value={selectedId ?? ''}
            onChange={(e) => {
              setRenaming(false)
              onSelect(e.target.value === '' ? null : e.target.value)
            }}
            disabled={anyBusy}
            className={INPUT}
          >
            <option value="">{proposals.length === 0 ? 'No proposals yet' : 'No proposal selected'}</option>
            {proposals.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>

        <form
          className="flex items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            void create()
          }}
        >
          <label className="flex flex-col text-xs text-gray-600">
            New proposal
            <input
              type="text"
              value={newName}
              maxLength={NAME_MAX}
              placeholder="Name"
              onChange={(e) => setNewName(e.target.value)}
              disabled={anyBusy}
              className={INPUT}
            />
          </label>
          <button type="submit" disabled={anyBusy || !newNameValid} className={BTN}>
            {busy === 'create' ? 'Creating…' : 'Create'}
          </button>
        </form>

        {selected ? (
          <div className="flex flex-wrap items-end gap-2">
            {renaming ? (
              <form
                className="flex items-end gap-2"
                onSubmit={(e) => {
                  e.preventDefault()
                  void rename()
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    setRenaming(false)
                  }
                }}
              >
                <label className="flex flex-col text-xs text-gray-600">
                  Proposal name
                  <input
                    type="text"
                    value={renameValue}
                    maxLength={NAME_MAX}
                    onChange={(e) => setRenameValue(e.target.value)}
                    disabled={anyBusy}
                    className={INPUT}
                  />
                </label>
                <button
                  type="submit"
                  disabled={anyBusy || renameValue.trim().length < 1 || renameValue.trim().length > NAME_MAX}
                  className={BTN}
                >
                  {busy === 'rename' ? 'Saving…' : 'Save name'}
                </button>
                <button type="button" onClick={() => setRenaming(false)} disabled={anyBusy} className={BTN}>
                  Cancel
                </button>
              </form>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setRenameValue(selected.name)
                  setRenaming(true)
                }}
                disabled={anyBusy}
                className={BTN}
              >
                Rename
              </button>
            )}
            <button type="button" onClick={() => setDiscardOpen(true)} disabled={anyBusy} className={BTN}>
              Discard
            </button>
          </div>
        ) : null}

        <button
          type="button"
          onClick={onImport}
          disabled={!selected || !onImport || anyBusy || navigating}
          title={!selected ? 'Select or create a proposal first' : undefined}
          className={BTN}
        >
          Import
        </button>
        <button
          type="button"
          onClick={() => void copyLink()}
          disabled={!selected}
          title={!selected ? 'Select or create a proposal first' : 'Copy a link to this proposal'}
          className={BTN}
        >
          Copy link
        </button>
        {onApplied ? (
          <button
            type="button"
            onClick={() => {
              if (!selected || !counts) return
              setApplied(null)
              setApplyFor({
                id: selected.id,
                name: selected.name,
                blockers: {
                  moves: counts.moves,
                  stale: counts.stale,
                  unresolved: counts.unresolved,
                  unavailable: counts.unavailable,
                  needsReview: counts.needsReview,
                  ineligible: counts.ineligible,
                },
              })
              setApplyOpen(true)
            }}
            disabled={!selected || anyBusy || navigating || !counts}
            title={!selected ? 'Select or create a proposal first' : 'Review the changes, then apply this proposal to the real assignments'}
            className={BTN}
          >
            Apply…
          </button>
        ) : null}
        {balance ? (
          <button
            type="button"
            onClick={() => setBalanceOpen((o) => !o)}
            aria-expanded={balanceOpen}
            disabled={!selected || anyBusy}
            title="Suggest moves that shorten distances and even out store counts"
            className={BTN}
          >
            Suggest balance
          </button>
        ) : null}
      </div>

      {selected && navigating ? (
        <p className="mt-3 text-xs text-gray-600" role="status" data-testid="proposal-loading">
          Loading the proposal…
        </p>
      ) : null}
      {selected && counts && !navigating ? (
        <div className="mt-3 flex flex-wrap items-center gap-2" data-testid="proposal-chips">
          <Chip testId="chip-moves" tone="neutral">
            {counts.moves} {counts.moves === 1 ? 'move' : 'moves'}
          </Chip>
          <Chip testId="chip-stale" tone={counts.stale > 0 ? 'warn' : 'neutral'}>
            {counts.stale} stale
          </Chip>
          <Chip testId="chip-unresolved" tone={counts.unresolved > 0 ? 'warn' : 'neutral'}>
            {counts.unresolved} unresolved
          </Chip>
          {counts.unavailable > 0 ? (
            <Chip testId="chip-unavailable" tone="warn">
              {counts.unavailable} {counts.unavailable === 1 ? 'target' : 'targets'} no longer available
            </Chip>
          ) : null}
          {counts.noChange > 0 ? (
            <Chip testId="chip-no-change" tone="neutral">
              {counts.noChange} no change
            </Chip>
          ) : null}
          <Chip testId="chip-review" tone={counts.needsReview > 0 ? 'warn' : 'neutral'}>
            {counts.needsReview} needs review
          </Chip>
          {counts.stale > 0 ? (
            <button type="button" onClick={() => void rebase()} disabled={anyBusy} className={BTN}>
              {rowsBusy ? 'Working…' : 'Rebase'}
            </button>
          ) : null}
          {counts.noChange > 0 ? (
            <button type="button" onClick={() => void onRemoveNoChange()} disabled={anyBusy} className={BTN}>
              {rowsBusy ? 'Working…' : `Remove ${counts.noChange} no-change ${counts.noChange === 1 ? 'row' : 'rows'}`}
            </button>
          ) : null}
          {counts.needsReview > 0 ? (
            <button type="button" onClick={() => void onRemoveReview()} disabled={anyBusy} className={BTN}>
              {rowsBusy
                ? 'Working…'
                : counts.needsReview === 1
                  ? 'Remove 1 row on a store that needs review'
                  : `Remove ${counts.needsReview} rows on stores that need review`}
            </button>
          ) : null}
          {counts.ineligible > 0 ? (
            <button type="button" onClick={() => void onRemoveIneligible()} disabled={anyBusy} className={BTN}>
              {rowsBusy ? 'Working…' : `Remove ${counts.ineligible} ineligible ${counts.ineligible === 1 ? 'row' : 'rows'}`}
            </button>
          ) : null}
        </div>
      ) : null}
      {selected && counts && !navigating && counts.stale > 0 ? (
        <p className="mt-1 text-xs text-gray-600">
          Stale: today&apos;s cover of the store changed after the move was saved. Rebase accepts the new starting point.
        </p>
      ) : null}
      {selected && counts && !navigating && counts.unavailable > 0 ? (
        <p className="mt-1 text-xs text-gray-600">
          No longer available: the SA the move names is not an active SA any more. Open the store to pick another SA, or revert it.
        </p>
      ) : null}
      {selected && counts && !navigating && counts.unresolved > 0 ? (
        <p className="mt-1 text-xs text-gray-600">
          Unresolved: the move names an SA who is not in the app yet. It is drawn as TBD and cannot be applied until the SA exists.
        </p>
      ) : null}
      {shareUrl ? (
        <label className="mt-2 flex flex-col text-xs text-gray-600" data-testid="share-fallback">
          Copy this link
          <input
            ref={shareRef}
            type="text"
            readOnly
            value={shareUrl}
            onFocus={(e) => e.currentTarget.select()}
            className={INPUT}
          />
        </label>
      ) : null}
      {balance && balanceOpen && selected ? (
        <BalanceSuggestionsList
          result={balance.result}
          names={balance.names}
          busy={balanceBusy || anyBusy}
          onAdd={(s) => void addOne(s)}
          onAddAll={() => void addAll()}
          onClose={() => setBalanceOpen(false)}
        />
      ) : null}
      {applied ? (
        <div
          role="status"
          data-testid="apply-success"
          className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded border border-green-300 bg-green-50 p-2 text-sm text-green-900"
        >
          <span>
            {applied.alreadyApplied
              ? `"${applied.name}" had already been applied.`
              : `Applied "${applied.name}": ${applied.counts.storesChanged} ${applied.counts.storesChanged === 1 ? 'store' : 'stores'} changed SA`}
            {!applied.alreadyApplied && applied.counts.storesAlreadyInPlace > 0
              ? `, ${applied.counts.storesAlreadyInPlace} already in place`
              : ''}
            {applied.alreadyApplied ? '' : '.'}
          </span>
          <Link href={client.manpowerHref} className="underline">
            Open Manpower
          </Link>
          <button type="button" onClick={() => setApplied(null)} className="underline">
            Dismiss
          </button>
        </div>
      ) : null}
      {notice ? (
        <p role="status" className="mt-2 text-sm text-gray-800" data-testid="proposal-notice">
          {notice}
        </p>
      ) : null}
      {error || rowsError ? (
        <p role="alert" className="mt-2 text-sm text-red-700" data-testid="proposal-error">
          {error ?? rowsError}
        </p>
      ) : null}

      {onApplied && applyFor ? (
        <ApplyDialog
          open={applyOpen}
          onOpenChange={setApplyOpen}
          proposalId={applyFor.id}
          proposalName={applyFor.name}
          blockers={applyFor.blockers}
          client={client}
          onApplied={(res) => {
            setApplied({ name: applyFor.name, counts: res.counts, alreadyApplied: res.alreadyApplied })
            onApplied(res.proposalId)
          }}
        />
      ) : null}
      <ConfirmActionDialog
        open={discardOpen}
        onOpenChange={setDiscardOpen}
        title={`Discard "${selected?.name ?? 'this proposal'}"?`}
        description="The proposal and its moves are removed from this list. Real assignments are not touched."
        confirmLabel="Discard"
        pendingLabel="Discarding…"
        pending={busy === 'discard'}
        onConfirm={() => void discard()}
      />
    </section>
  )
}
