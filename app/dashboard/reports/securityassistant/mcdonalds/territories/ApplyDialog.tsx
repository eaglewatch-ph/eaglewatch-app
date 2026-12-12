'use client'

// "Apply" dialog for a draft proposal (PR C): shows exactly what applying would change, then writes it once, on the admin's
// confirm. It sits inside ConfirmActionDialog, so Escape, Cancel and focus-return behave like the sibling confirms.
//
//   1. Blocked   unresolved / stale / needs-review / unavailable / ineligible rows exist. The reasons are listed and Apply is
//                disabled; nothing is sent to the server. (The server refuses the same rows again, so this is a courtesy.)
//   2. Checking  `previewApply` is a dry run: it writes nothing and returns the changes plus a `diff_hash`.
//   3. Preview   the changes grouped by the SA who gains the stores, the stores already in place, and the plain-words
//                consequence for the DMC (decision 10). Apply is enabled only now, and sends the hash it was shown.
//   4. Result    applied -> the page shows a success banner (via `onApplied`) and this closes. Otherwise the dialog stays open
//                and says why (busy, the diff moved, refused rows, proposal gone) with "Review again", which re-runs the dry run.
//
// A REJECTED server-action call shows fixed text and leaves a breadcrumb (h34); the real run may have landed, so its text says
// so. No store or SA name is ever logged. The description is phrasing content only (Radix renders it inside a <p>).
import { useCallback, useEffect, useRef, useState } from 'react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { MCDO_TERRITORY_CLIENT, type TerritoryClientConfig } from '@/lib/sa-territories/clients'
import { APPLY_REFUSAL_TEXT, type ApplyChange, type ApplyCounts, type ApplyInPlace, type ApplyOutcome, type ApplyRefusal } from '@/lib/sa-territories/apply'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { failedText, maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { applyProposal, previewApply, type ApplyActionResult } from './apply-actions'

/** What stops a proposal from being applied, straight from the proposal panel's chips. */
export interface ApplyBlockers {
  moves: number
  stale: number
  unresolved: number
  unavailable: number
  needsReview: number
  ineligible: number
}

export interface ApplyDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  proposalId: string
  proposalName: string
  blockers: ApplyBlockers
  /** The apply landed (or the proposal was already applied): the page paints the banner and leaves the proposal. */
  onApplied: (result: { proposalId: string; counts: ApplyCounts; alreadyApplied: boolean }) => void
  /** Which client's page this is (wording only; the proposal carries its own client). Defaults to McDonald's. */
  client?: TerritoryClientConfig
}

type View =
  | { kind: 'checking' }
  | { kind: 'preview'; diffHash: string; changes: ApplyChange[]; alreadyInPlace: ApplyInPlace[] }
  | { kind: 'refused'; refusals: ApplyRefusal[] }
  | { kind: 'busy' }
  | { kind: 'changed' }
  | { kind: 'gone'; text: string }
  | { kind: 'error'; text: string }

const BUSY_TEXT = 'Another change to store assignments is in progress. Wait a moment, then review again.'
const CHANGED_TEXT = 'The changes moved since you last looked (someone changed an assignment or the proposal). Review the new list before applying.'
const DISCARDED_TEXT = 'This proposal has been discarded, so it cannot be applied.'
const NOT_FOUND_TEXT = 'This proposal no longer exists. Refresh the page.'

const LINK_BTN = cn(TAP_ALWAYS, 'rounded border border-gray-300 bg-white px-3 text-sm text-gray-800 hover:bg-gray-50')

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** Why Apply is unavailable right now, one plain sentence per cause. Empty = nothing blocks it. */
export function blockReasons(b: ApplyBlockers, clientLabel: string = MCDO_TERRITORY_CLIENT.label): string[] {
  const out: string[] = []
  if (b.moves === 0) out.push('The proposal has no moves yet.')
  if (b.unresolved > 0) {
    out.push(`${plural(b.unresolved, 'move names', 'moves name')} an SA who is not in the app yet. Pick an existing SA for ${b.unresolved === 1 ? 'it' : 'each'}, or remove ${b.unresolved === 1 ? 'it' : 'them'}.`)
  }
  if (b.stale > 0) {
    out.push(`${plural(b.stale, 'move is', 'moves are')} stale: who covers the store changed after the move was saved. Rebase the proposal first.`)
  }
  if (b.needsReview > 0) {
    out.push(`${plural(b.needsReview, 'move is', 'moves are')} on a store with an inconsistent SA assignment. Remove ${b.needsReview === 1 ? 'it' : 'them'} or fix the store first.`)
  }
  if (b.unavailable > 0) {
    out.push(`${plural(b.unavailable, 'move names', 'moves name')} an SA who is no longer active. Pick another SA or remove ${b.unavailable === 1 ? 'it' : 'them'}.`)
  }
  if (b.ineligible > 0) {
    out.push(`${plural(b.ineligible, 'move is', 'moves are')} on a store that is no longer an active ${clientLabel} store. Remove ${b.ineligible === 1 ? 'it' : 'them'}.`)
  }
  return out
}

const storeLabel = (s: { storeName: string; storeCode: string | null }): string =>
  s.storeCode ? `${s.storeName} (${s.storeCode})` : s.storeName

/** The changes grouped by the SA who gains the stores (A to Z), stores A to Z inside each group. */
export function groupByIncomingSa(changes: readonly ApplyChange[]): Array<{ employeeId: string; name: string; changes: ApplyChange[] }> {
  const by = new Map<string, { employeeId: string; name: string; changes: ApplyChange[] }>()
  for (const c of changes) {
    const g = by.get(c.toEmployeeId) ?? { employeeId: c.toEmployeeId, name: c.toName, changes: [] }
    g.changes.push(c)
    by.set(c.toEmployeeId, g)
  }
  const groups = [...by.values()].sort((a, b) => a.name.localeCompare(b.name) || a.employeeId.localeCompare(b.employeeId))
  for (const g of groups) g.changes.sort((a, b) => a.storeName.localeCompare(b.storeName) || a.detachmentId.localeCompare(b.detachmentId))
  return groups
}

/** SAs who lose stores, with how many (A to Z), plus how many stores had nobody on them. */
function leaving(changes: readonly ApplyChange[]): { rows: Array<{ name: string; count: number }>; nobody: number } {
  const by = new Map<string, { name: string; count: number }>()
  let nobody = 0
  for (const c of changes) {
    if (!c.fromEmployeeId) {
      nobody += 1
      continue
    }
    const g = by.get(c.fromEmployeeId) ?? { name: c.fromName ?? 'Unknown SA', count: 0 }
    g.count += 1
    by.set(c.fromEmployeeId, g)
  }
  return { rows: [...by.values()].sort((a, b) => a.name.localeCompare(b.name)), nobody }
}

function Block({ children, className, testId }: { children: React.ReactNode; className?: string; testId?: string }) {
  return (
    <span className={cn('block', className)} data-testid={testId}>
      {children}
    </span>
  )
}

export default function ApplyDialog({ open, onOpenChange, proposalId, proposalName, blockers, onApplied, client = MCDO_TERRITORY_CLIENT }: ApplyDialogProps) {
  const safeRefresh = useSafeRefresh()
  const reasons = blockReasons(blockers, client.label)
  const blocked = reasons.length > 0
  const [view, setView] = useState<View>({ kind: 'checking' })
  const [pending, setPending] = useState(false)
  // Only the latest dry run may paint: a closed dialog or a newer "Review again" invalidates the one still in flight.
  const seq = useRef(0)
  // The parent's callbacks change identity every render: read them through a ref so they never retrigger the dry run.
  const callbacks = useRef({ onApplied, onOpenChange })
  useEffect(() => {
    callbacks.current = { onApplied, onOpenChange }
  })

  // A server answer as a view; null when it says the proposal is applied (the page takes over via onApplied and this closes).
  const handle = useCallback(
    (res: ApplyActionResult): View | null => {
      if ('error' in res) return { kind: 'error', text: res.error }
      if (res.data.kind === 'applied') {
        seq.current += 1
        callbacks.current.onApplied({ proposalId, counts: res.data.result, alreadyApplied: res.data.alreadyApplied })
        setView({ kind: 'checking' })
        callbacks.current.onOpenChange(false)
        return null
      }
      return viewFor(res.data)
    },
    [proposalId],
  )

  // The server answered (any result, never a rejection): drop a connection-lost toast the user followed. A dry run, a returned error and a
  // refusal revalidate nothing, so a refresh owed from an earlier rejection runs now; an applied run revalidated the page itself.
  const reached = useCallback(
    (res: ApplyActionResult) => {
      const revalidated = !('error' in res) && res.data.kind === 'applied'
      if (noteServerReached() && !revalidated) void safeRefresh()
    },
    [safeRefresh],
  )

  const review = useCallback(async () => {
    const mine = ++seq.current
    setView({ kind: 'checking' })
    try {
      const res = await previewApply({ proposalId })
      reached(res)
      if (mine !== seq.current) return
      const next = handle(res)
      if (next) setView(next)
    } catch (e) {
      if (isNextRedirect(e)) return
      if (mine !== seq.current) return
      addBreadcrumbLazy('action.rejected', 'sa-territories:apply-preview')
      setView({ kind: 'error', text: actionFailureText(e, failedText('Checking the changes')) })
    }
  }, [proposalId, handle, reached])

  // Opening runs the dry run (unless the page already knows something blocks it). Closing invalidates any run in flight.
  useEffect(() => {
    if (!open) {
      seq.current += 1
      return
    }
    if (!blocked) void review()
  }, [open, blocked, review])

  const close = (next: boolean) => {
    if (!next) {
      seq.current += 1
      setView({ kind: 'checking' })
    }
    onOpenChange(next)
  }

  const confirm = async () => {
    if (view.kind !== 'preview' || pending || blocked) return
    setPending(true)
    const mine = ++seq.current
    try {
      const res = await applyProposal({ proposalId, expectedDiffHash: view.diffHash })
      reached(res)
      if (mine !== seq.current) return
      const next = handle(res)
      if (next) setView(next)
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'sa-territories:apply')
      // The write may have landed before the connection dropped: say so, and refresh so the page tells the truth.
      setView({ kind: 'error', text: actionFailureText(e, maybeDoneText('Applying the proposal', 'applied')) })
      if (!isSignedOutRejection(e)) void safeRefresh()
    } finally {
      setPending(false)
    }
  }

  const changeCount = view.kind === 'preview' ? view.changes.length : 0
  const canConfirm = !blocked && view.kind === 'preview'

  return (
    <ConfirmActionDialog
      open={open}
      onOpenChange={close}
      title={`Apply "${proposalName}" to the real assignments?`}
      description={<Body blocked={blocked} reasons={reasons} view={view} onReview={() => void review()} reviewDisabled={pending} />}
      confirmLabel={view.kind !== 'preview' ? 'Apply' : changeCount > 0 ? `Apply ${plural(changeCount, 'change', 'changes')}` : 'Mark as applied'}
      pendingLabel="Applying…"
      pending={pending}
      confirmDisabled={!canConfirm}
      onConfirm={() => void confirm()}
    />
  )
}

/** A non-applied outcome as a view. */
function viewFor(o: Exclude<ApplyOutcome, { kind: 'applied' }>): View {
  switch (o.kind) {
    case 'preview':
      return { kind: 'preview', diffHash: o.diffHash, changes: o.changes, alreadyInPlace: o.alreadyInPlace }
    case 'refused':
      return { kind: 'refused', refusals: o.refusals }
    case 'busy':
      return { kind: 'busy' }
    case 'diff_changed':
      return { kind: 'changed' }
    case 'discarded':
      return { kind: 'gone', text: DISCARDED_TEXT }
    case 'not_found':
      return { kind: 'gone', text: NOT_FOUND_TEXT }
  }
}

function Body({
  blocked,
  reasons,
  view,
  onReview,
  reviewDisabled,
}: {
  blocked: boolean
  reasons: string[]
  view: View
  onReview: () => void
  reviewDisabled: boolean
}) {
  const reviewButton = (
    <button type="button" onClick={onReview} disabled={reviewDisabled} className={cn(LINK_BTN, 'mt-3')}>
      Review again
    </button>
  )

  if (blocked) {
    return (
      <Block testId="apply-blocked">
        <Block>Applying is not possible yet:</Block>
        <Block className="mt-2 space-y-1 text-gray-800" >
          {reasons.map((r) => (
            <Block key={r}>• {r}</Block>
          ))}
        </Block>
        <Block className="mt-2">Fix these in the proposal, then open Apply again. Nothing has been changed.</Block>
      </Block>
    )
  }

  switch (view.kind) {
    case 'checking':
      return (
        <Block testId="apply-checking">
          <span role="status">Checking exactly what would change…</span>
        </Block>
      )
    case 'busy':
      return (
        <Block testId="apply-busy">
          <span role="alert">{BUSY_TEXT}</span>
          {reviewButton}
        </Block>
      )
    case 'changed':
      return (
        <Block testId="apply-changed">
          <span role="alert">{CHANGED_TEXT}</span>
          {reviewButton}
        </Block>
      )
    case 'gone':
      return (
        <Block testId="apply-gone">
          <span role="alert">{view.text}</span>
        </Block>
      )
    case 'error':
      return (
        <Block testId="apply-error">
          <span role="alert">{view.text}</span>
          {reviewButton}
        </Block>
      )
    case 'refused':
      return (
        <Block testId="apply-refused">
          <span role="alert">Nothing was applied. {plural(view.refusals.length, 'store cannot', 'stores cannot')} be changed right now:</span>
          <Block className="mt-2 max-h-[40dvh] space-y-1 overflow-y-auto text-gray-800">
            {view.refusals.map((r) => (
              <Block key={r.detachmentId} testId="apply-refusal">
                <strong>{storeLabel(r)}</strong>: {APPLY_REFUSAL_TEXT[r.code]}
              </Block>
            ))}
          </Block>
          {reviewButton}
        </Block>
      )
    case 'preview':
      return <Preview view={view} />
  }
}

function Preview({ view }: { view: Extract<View, { kind: 'preview' }> }) {
  const groups = groupByIncomingSa(view.changes)
  const out = leaving(view.changes)
  const n = view.changes.length
  return (
    <Block testId="apply-preview">
      <Block testId="apply-summary" className="text-gray-900">
        {n === 0
          ? 'No store changes SA: every move already matches today’s cover.'
          : `${plural(n, 'store changes', 'stores change')} SA`}
        {view.alreadyInPlace.length > 0 ? `; ${plural(view.alreadyInPlace.length, 'store is', 'stores are')} already in place and will be left alone` : ''}.
      </Block>

      {groups.length > 0 ? (
        <Block className="mt-2 max-h-[40dvh] space-y-2 overflow-y-auto" testId="apply-groups">
          {groups.map((g) => (
            <Block key={g.employeeId} testId="apply-group">
              <strong>
                {g.name} takes {plural(g.changes.length, 'store', 'stores')}
              </strong>
              {g.changes.map((c) => (
                <Block key={c.detachmentId} className="pl-3">
                  {storeLabel(c)} <span className="text-gray-600">{c.fromName ? `from ${c.fromName}` : 'had no SA'}{c.joinGroup != null ? `, joins ${g.name}'s other stores (now group ${c.joinGroup})` : ''}</span>
                </Block>
              ))}
            </Block>
          ))}
        </Block>
      ) : null}

      {out.rows.length > 0 || out.nobody > 0 ? (
        <Block className="mt-2" testId="apply-leaving">
          Giving up stores: {out.rows.map((r) => `${r.name} (${r.count})`).join(', ')}
          {out.nobody > 0 ? `${out.rows.length > 0 ? '; ' : ''}${plural(out.nobody, 'store', 'stores')} had no SA` : ''}.
        </Block>
      ) : null}

      {view.alreadyInPlace.length > 0 ? (
        <Block className="mt-2" testId="apply-in-place">
          Already in place:{' '}
          {view.alreadyInPlace
            .map(storeLabel)
            .sort((a, b) => a.localeCompare(b))
            .join(', ')}
          .
        </Block>
      ) : null}

      <Block className="mt-3 rounded border border-amber-300 bg-amber-50 p-2 text-amber-900" testId="apply-consequence">
        <strong>This takes effect immediately.</strong> Who covers a store decides who can work on its DMC. In a period that is still
        open, the SA who gives up a store loses access to that store’s earlier work dates and the SA who takes it gains them. Closed
        periods stay closed for non-admins, DTR entries that are already filed or confirmed are not changed, and head-SA exceptions
        still apply. There is no undo button: the before and after are saved so the owner can arrange a restore.
      </Block>
    </Block>
  )
}
