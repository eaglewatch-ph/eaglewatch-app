'use client'
// Settings > AI Grammar > "API accounts": the two Anthropic accounts behind the AI check (plan Task 17, spec D18). Shown only
// when a second key is set. Plain data in; the server actions re-validate everything and gate on super admin.
// An admin picks which account is used first and renames each account (stored in ai_grammar_key_slots: priority, label).
import { useEffect, useRef, useState, useTransition } from 'react'
import { Pencil } from 'lucide-react'
import { toast } from 'sonner'
import type { KeyPoolView, SlotStatus } from '@/lib/ai-grammar/key-pool'
import { formatUsd } from '@/lib/ai-grammar/metrics'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { saveAiGrammarSlotCap, resetAiGrammarSlot, saveAiGrammarSlotFirst, saveAiGrammarSlotLabel } from './actions'

// Fixed text for an action that REJECTED (stale action id after a deploy, dropped connection): the write may have landed.
const RETRY_TEXT = 'Could not reach the server. Check your connection and try again; the change may already be saved.'

const STATUS_LABEL: Record<SlotStatus, string> = {
  active: 'Active', capped: 'Capped for this month', exhausted: 'Out of credit', disabled: 'Switched off', not_configured: 'Key not set',
}
const STATUS_STYLE: Record<SlotStatus, string> = {
  active: 'bg-green-50 text-green-800 border-green-200',
  capped: 'bg-amber-50 text-amber-900 border-amber-200',
  exhausted: 'bg-red-50 text-red-900 border-red-200',
  disabled: 'bg-gray-50 text-gray-700 border-gray-200',
  not_configured: 'bg-gray-50 text-gray-700 border-gray-200',
}

export default function AiGrammarKeySlots({ view }: { view: KeyPoolView }) {
  const [caps, setCaps] = useState<Record<number, string>>(() => Object.fromEntries(view.slots.map((s) => [s.slot, String(s.capUsd)])))
  const [busy, setBusy] = useState<string | null>(null)
  const [, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()
  const [editing, setEditing] = useState<1 | 2 | null>(null)
  const [draft, setDraft] = useState('')
  const renameRef = useRef<HTMLInputElement>(null)

  // The accounts in "use first" order: the first is tried first, the second is the fallback.
  const ordered = view.order.map((id) => view.slots.find((s) => s.slot === id)).filter((s): s is KeyPoolView['slots'][number] => !!s)
  const first = ordered[0]
  const second = ordered[1]

  useEffect(() => {
    if (editing) renameRef.current?.focus()
  }, [editing])

  // Escape dismisses the rename editor (same idiom as the client-groups rename); inert mid-save.
  useEffect(() => {
    if (!editing) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && busy !== `label${editing}`) setEditing(null)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [editing, busy])

  // Runs one write: busy lock, the server's returned error as a toast, a rejected call as the fixed retry text (+ one safe refresh).
  async function run(key: string, step: string, call: () => Promise<{ error?: string }>, done: string, onOk?: () => void) {
    if (busy !== null) return
    setBusy(key)
    try {
      const r = await call()
      const owed = noteServerReached() // the server answered: a toast from an earlier rejected call is stale; ok revalidates the page
      if (r.error) {
        toast.error(r.error)
        if (owed) void safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
        return
      }
      onOk?.()
      toast.success(done)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', `ai-grammar-accounts:${step}`)
      toast.error(actionFailureText(e, RETRY_TEXT))
      if (!isSignedOutRejection(e)) void safeRefresh()
    } finally {
      setBusy(null)
    }
  }

  function chooseFirst(slot: 1 | 2) {
    if (first?.slot === slot) return
    void run('first', 'first', () => saveAiGrammarSlotFirst(slot), 'Order saved.')
  }

  function startRename(slot: 1 | 2, label: string) {
    setEditing(slot)
    setDraft(label)
  }

  function saveLabel(slot: 1 | 2, current: string) {
    const next = draft.trim()
    if (next === current) { setEditing(null); return }
    void run(`label${slot}`, 'label', () => saveAiGrammarSlotLabel(slot, next), 'Name saved.', () => setEditing(null))
  }

  function saveCap(slot: 1 | 2) {
    const n = Number(caps[slot])
    if (!Number.isFinite(n) || n < 0) { toast.error('Enter a valid cap.'); return }
    setBusy(`cap${slot}`)
    startTransition(async () => {
      const r = await saveAiGrammarSlotCap(slot, n)
      setBusy(null)
      if (r.error) toast.error(r.error)
      else toast.success('Cap saved.')
    })
  }

  function reset(slot: 1 | 2) {
    setBusy(`reset${slot}`)
    startTransition(async () => {
      const r = await resetAiGrammarSlot(slot)
      setBusy(null)
      if (r.error) toast.error(r.error)
      else toast.success('Account put back in use.')
    })
  }

  return (
    <div className="rounded-lg border border-gray-200 bg-white p-5 space-y-3" aria-labelledby="ai-grammar-accounts-heading">
      <div>
        <h3 id="ai-grammar-accounts-heading" className="text-sm font-semibold text-gray-800">API accounts</h3>
        <p className="text-xs text-gray-500">
          The AI check uses {first?.label ?? 'the first account'} until it reaches its monthly cap, then switches to {second?.label ?? 'the other account'} by itself (also if an account
          runs out of credit or is refused). It pauses only when both are unavailable. Caps and spend are per month (PHT).
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span id="ai-grammar-use-first-label" className="text-xs font-medium text-gray-600">Use first</span>
        <div role="radiogroup" aria-labelledby="ai-grammar-use-first-label" className="inline-flex flex-wrap rounded-lg border border-gray-300 overflow-hidden">
          {[...view.slots].sort((a, b) => a.slot - b.slot).map((s) => (
            <button
              key={s.slot} type="button" role="radio" aria-checked={first?.slot === s.slot}
              disabled={busy !== null} onClick={() => chooseFirst(s.slot)}
              className={cn('px-3 py-2 text-sm border-r last:border-r-0 border-gray-300 disabled:opacity-60', TAP_MD,
                first?.slot === s.slot ? 'bg-gray-900 text-white' : 'bg-white text-gray-700 hover:bg-gray-50')}
            >
              {s.label}
            </button>
          ))}
        </div>
        {busy === 'first' && <span role="status" className="text-xs text-gray-500">Saving…</span>}
      </div>
      {view.pick.slot === null && (
        <p role="status" className="rounded-md bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-900">
          No account is available right now ({view.pick.reason === 'all_capped' ? 'both are at their monthly cap' : view.pick.reason === 'all_exhausted' ? 'both are out of credit' : 'no key is set'}), so AI checks are paused.
        </p>
      )}
      <ul className="space-y-3">
        {ordered.map((s, i) => {
          const pct = s.capUsd > 0 ? Math.min(100, Math.round((s.spendUsd / s.capUsd) * 100)) : 100
          return (
            <li key={s.slot} className="rounded-md border border-gray-100 bg-gray-50 px-3 py-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                {editing === s.slot ? (
                  <form
                    onSubmit={(e) => { e.preventDefault(); saveLabel(s.slot, s.label) }}
                    className="flex flex-wrap items-center gap-2"
                  >
                    <input
                      ref={renameRef} aria-label={`New name for ${s.label}`} value={draft} maxLength={40}
                      onChange={(e) => setDraft(e.target.value)}
                      className={cn('w-52 rounded border border-gray-300 px-2 py-1 text-sm', TAP_MD)}
                    />
                    <button type="submit" disabled={busy !== null || draft.trim().length === 0} className={cn('rounded bg-gray-900 px-3 py-1 text-sm text-white disabled:opacity-60', TAP_MD)}>
                      {busy === `label${s.slot}` ? 'Saving…' : 'Save'}
                    </button>
                    <button
                      type="button" onClick={() => setEditing(null)} disabled={busy === `label${s.slot}`}
                      className={cn('rounded border border-gray-300 bg-white px-3 py-1 text-sm text-gray-800 hover:bg-gray-50 disabled:opacity-60', TAP_MD)}
                    >
                      Cancel
                    </button>
                  </form>
                ) : (
                  <span className="flex items-center gap-1.5">
                    <span className="text-sm font-medium text-gray-800">{s.label}</span>
                    <button
                      type="button" aria-label={`Rename ${s.label}`} onClick={() => startRename(s.slot, s.label)} disabled={busy !== null}
                      className={cn('inline-flex items-center justify-center rounded text-gray-500 hover:bg-gray-200 hover:text-gray-800 disabled:opacity-60', TAP_MD)}
                    >
                      <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <span className="text-xs text-gray-500">· {i === 0 ? 'used first' : 'fallback'}</span>
                  </span>
                )}
                <span className={cn('rounded border px-2 py-0.5 text-xs', STATUS_STYLE[s.status])}>{STATUS_LABEL[s.status]}</span>
              </div>
              <div
                role="progressbar" aria-label={`${s.label} spend this month`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}
                className="h-2 w-full overflow-hidden rounded bg-gray-200"
              >
                <div className={cn('h-full', pct >= 100 ? 'bg-red-500' : pct >= 80 ? 'bg-amber-500' : 'bg-green-500')} style={{ width: `${pct}%` }} />
              </div>
              <p className="text-xs text-gray-600">{formatUsd(s.spendUsd)} of {formatUsd(s.capUsd)} this month</p>
              {s.status === 'exhausted' && (
                <p className="text-xs text-gray-600">
                  {s.exhaustedReason === 'auth' ? 'The key was refused.' : s.exhaustedReason === 'billing_denied' ? 'Refused for a billing reason.' : 'Ran out of credit.'}
                  {' '}It comes back on {s.monthResetsOn ?? 'the 1st of next month'}, or reset it below once it is topped up.
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <label htmlFor={`ai-grammar-slot-cap-${s.slot}`} className="text-xs text-gray-500">Cap (USD)</label>
                <input
                  id={`ai-grammar-slot-cap-${s.slot}`} type="number" inputMode="decimal" min="0" step="0.01" value={caps[s.slot] ?? ''}
                  onChange={(e) => setCaps((c) => ({ ...c, [s.slot]: e.target.value }))}
                  className={cn('w-28 rounded border border-gray-300 px-2 py-1 text-sm', TAP_MD)}
                />
                <button type="button" onClick={() => saveCap(s.slot)} disabled={busy !== null} className={cn('rounded bg-gray-900 px-3 py-1 text-sm text-white disabled:opacity-60', TAP_MD)}>
                  Save
                </button>
                {s.status === 'exhausted' && (
                  <button type="button" onClick={() => reset(s.slot)} disabled={busy !== null} className={cn('rounded border border-gray-300 bg-white px-3 py-1 text-sm text-gray-800 hover:bg-gray-50 disabled:opacity-60', TAP_MD)}>
                    Reset
                  </button>
                )}
              </div>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
