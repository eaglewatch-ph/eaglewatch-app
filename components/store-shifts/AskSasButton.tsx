'use client'
// components/store-shifts/AskSasButton.tsx
//
// "Ask SAs about N stores with no sound-offs" (spec §6) — sits beside the filter chips in the Fill
// duty-windows dialog. A store with no sound-offs in the evidence window has nothing to fill its window
// from, so the office asks the store's SA directly (notifySaAboutDqBulk does the sending; the SERVER
// re-derives which stores may be asked, this only offers the button).
//
// Idle -> ConfirmActionDialog -> sending (can run tens of seconds: busy label, nothing else clickable)
// -> a result line. Per-button busy state, not useTransition (the write and the refresh must not share
// one transition). At most ONE refresh, only when something was sent (or when the call died with its
// outcome unknown). Inside the Fill dialog the refresh is DEFERRED to the owner (`onRefreshNeeded`, run
// once when the dialog closes): fresh server props mid-edit would reset the admin's typed windows.
// Standalone (no callback) it refreshes at once. A rejected call never shows raw error text (Rule S).
//
// A batch is at most ASK_SA_CAP targets: over that, the first ASK_SA_CAP are asked and the confirm says so.
// Pressing again must move on to the rest, never re-ask the same first batch, so every pair of a submitted
// batch is remembered by what happened to it: sent / already asked this week -> done; persistently unaskable
// (no SA, no login, opted out, not eligible, switched off) -> not re-sent in this dialog session; failed
// (error) or never started (ran out of time) -> attempted but still retried, AFTER every never-attempted
// pair, so a block of unaskable stores at the front can never starve the valid ones behind it.

import { useState } from 'react'
import { Bell } from 'lucide-react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { notifySaAboutDqBulk } from '@/app/dashboard/admin/master-lists/stores/dq-fix-actions'
import { ASK_SA_CAP, type AskSaTarget } from '@/lib/store-shifts/ask-sa-eligibility'
import { askSaAlreadyAskedText, askSaButtonLabel, askSaConfirmText, askSaResultText } from '@/lib/store-shifts/backfill-dialog-model'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type Status = { tone: 'ok' | 'warn' | 'error'; text: string }

const FAILED = 'Sending failed — check your connection and try again.'

/** A failed result carries `error` (and a rate-limit result a friendly `message`): prefer the message. */
function failureText(res: unknown): string {
  if (res && typeof res === 'object') {
    const r = res as { message?: unknown; error?: unknown }
    if (typeof r.message === 'string' && r.message) return r.message
    if (typeof r.error === 'string' && r.error) return r.error
  }
  return FAILED
}

const TONE: Record<Status['tone'], string> = {
  ok: 'text-emerald-700',
  warn: 'text-amber-800',
  error: 'text-red-700',
}

const pairKey = (detId: string, shift: string) => `${detId}:${shift}`

/** Skip reasons that cannot change by asking again within this session. */
const PERMANENT_SKIPS: ReadonlySet<string> = new Set(['already_sent', 'no_sa', 'no_login', 'opted_out', 'not_eligible', 'disabled'])

export default function AskSasButton({ client, targets, alreadyAsked = 0, onRefreshNeeded }: {
  client: 'ps' | 'mcdo'
  targets: AskSaTarget[]
  /** Distinct stores left out of `targets` because their SA was already asked this week (the server read the claims). */
  alreadyAsked?: number
  /** Called instead of a safe refresh when a refresh is due; the owner runs it later, once. */
  onRefreshNeeded?: () => void
}) {
  const safeRefresh = useSafeRefresh()
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<Status | null>(null)

  // Pairs finished in this session (sent, already asked this week, or persistently unaskable): not offered again.
  const [asked, setAsked] = useState<ReadonlySet<string>>(() => new Set())
  // Pairs submitted in a batch whose outcome is retryable (error / not started): offered again, but only after
  // every pair that has never been attempted.
  const [retryable, setRetryable] = useState<ReadonlySet<string>>(() => new Set())
  const remaining = targets.filter((t) => !asked.has(pairKey(t.detId, t.shift)))
  // The server rejects more than ASK_SA_CAP and charges the 5/hour rate limit for it, so never send more.
  const isRetry = (t: AskSaTarget) => retryable.has(pairKey(t.detId, t.shift))
  const batch = [...remaining.filter((t) => !isRetry(t)), ...remaining.filter(isRetry)].slice(0, ASK_SA_CAP)
  const stores = new Set(remaining.map((t) => t.detId)).size

  // After the server ANSWERED with something sent: the plain repaint (probes first when standalone: useSafeRefresh).
  const refreshLater = () => (onRefreshNeeded ? onRefreshNeeded() : void safeRefresh())
  // Recovery (a REJECTED call may have sent some messages, or an earlier rejection left a refresh owed): inside the Fill dialog it is deferred to
  // the owner like the plain one (fresh props mid-edit would reset the typed windows); standalone it probes first (useSafeRefresh).
  const recoverLater = () => (onRefreshNeeded ? onRefreshNeeded() : void safeRefresh())

  function start() {
    setStatus(null)
    setConfirmOpen(true)
  }

  async function send() {
    setBusy(true)
    try {
      let res: Awaited<ReturnType<typeof notifySaAboutDqBulk>>
      const submitted = batch
      try {
        res = await notifySaAboutDqBulk({ client, targets: submitted })
      } catch (e) {
        if (isNextRedirect(e)) return // navigating away
        addBreadcrumbLazy('action.rejected', 'store-shifts:ask-sas')
        // The call itself rejected (network drop, deploy): some messages may already have gone out, so
        // repaint once, and never show the raw message.
        setStatus({ tone: 'error', text: actionFailureText(e, FAILED) })
        if (!isSignedOutRejection(e)) recoverLater() // signed out: the repaint is a session-less GET to /login (#2066)
        return
      }
      // The server answered (ok or a returned error): settles the connection toast; true when an earlier rejected call still owes a refresh.
      const refreshOwed = noteServerReached()
      if ('ok' in res && res.ok) {
        const text = askSaResultText(res)
        const partial = res.buckets.already_sent.length + res.buckets.no_login.length
          + res.buckets.other.length + res.buckets.not_started.length > 0
        setStatus({ tone: partial ? 'warn' : 'ok', text })
        if (res.sent.length > 0) refreshLater()
        else if (refreshOwed) recoverLater()
        const done = new Set<string>()
        // Each shift is finished by ITS OWN outcome: the store-level `reason` is only the worst one for display, and
        // would also finish a sibling shift that merely failed.
        for (const x of res.sent) {
          for (const sh of x.shifts) done.add(pairKey(x.detId, sh))
          for (const [sh, r] of Object.entries(x.shiftReasons ?? {})) if (PERMANENT_SKIPS.has(r)) done.add(pairKey(x.detId, sh))
        }
        for (const x of res.skipped) {
          for (const sh of x.shifts) {
            const own = x.shiftReasons?.[sh] ?? x.reason
            if (PERMANENT_SKIPS.has(own)) done.add(pairKey(x.detId, sh))
          }
        }
        setAsked((prev) => new Set([...prev, ...done]))
        // Everything else in the batch was attempted without a final answer (error / not started / the unsent
        // shift of a partly-sent store): retry it, but behind the pairs never attempted.
        setRetryable((prev) => {
          const next = new Set(prev)
          for (const t of submitted) { const k = pairKey(t.detId, t.shift); if (!done.has(k)) next.add(k) }
          return next
        })
      } else {
        setStatus({ tone: 'error', text: failureText(res) })
        if (refreshOwed) recoverLater()
      }
    } finally {
      setBusy(false)
      setConfirmOpen(false)
    }
  }

  // Nothing left to ask: show only the last result (if any) so it does not vanish with the button.
  if (remaining.length === 0 && !status && alreadyAsked === 0) return null

  return (
    <div className="flex flex-wrap items-center gap-2">
      {remaining.length > 0 ? <button
        type="button"
        disabled={busy}
        onClick={start}
        className={cn(
          TAP_MD,
          'inline-flex items-center gap-1.5 rounded-md border border-amber-300 bg-amber-50 px-2.5 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-60',
        )}
      >
        <Bell className="h-3.5 w-3.5" aria-hidden="true" />
        {busy ? 'Sending…' : askSaButtonLabel(stores)}
      </button> : null}
      {alreadyAsked > 0 ? <span className="text-xs text-gray-500">{askSaAlreadyAskedText(alreadyAsked)}</span> : null}
      <span role="status" aria-live="polite" className={cn('text-xs font-medium', status ? TONE[status.tone] : '')}>
        {status?.text}
      </span>
      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Ask the SAs?"
        description={askSaConfirmText(new Set(batch.map((t) => t.detId)).size, remaining.length > batch.length)}
        confirmLabel="Send"
        pendingLabel="Sending…"
        pending={busy}
        onConfirm={send}
      />
    </div>
  )
}
