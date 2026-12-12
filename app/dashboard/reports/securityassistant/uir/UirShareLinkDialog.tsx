'use client'

import { useEffect, useState, useTransition } from 'react'
import { toast } from 'sonner'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { SHARE_TTL_CHOICES, DEFAULT_SHARE_TTL_DAYS, MAX_SHARE_TTL_DAYS } from '@/lib/uir/share-token'
import { useActiveShareLink } from '@/lib/sharing/use-active-share-link'
import { ShareLinkLookupStatus } from '@/components/sharing/ShareLinkLookupStatus'
import {
  getActiveUirShareLink, generateUirShareLink, revokeUirShareLink, emailUirShareLink,
  extendUirShareLink,
} from './share-actions'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
// End of the picked Manila day whatever the browser's timezone (it was the browser's local 23:59:59).
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { useToday } from '@/lib/datetime/today-context'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { useUirPendingForShare } from '@/components/reports/ai-grammar/useUirPendingForShare'
import { sharePendingText } from '@/components/reports/ai-grammar/uir-pending-tally'

/** A radio option whose wrapping `<label>` is the 44px target — the `CheckRow`
 *  idiom (`mcdonalds/inspection/new/SAInspectionSPForm.tsx`) adapted for a
 *  radio: the real input stays `sr-only` (name/value/checked preserved, so it
 *  still groups + posts normally), a dot glyph renders the selected state. */
function ModeRadio({
  name, value, label, checked, onChange,
}: { name: string; value: string; label: string; checked: boolean; onChange: () => void }) {
  return (
    <label className={`inline-flex items-center gap-2 px-3 rounded-lg cursor-pointer transition-colors border text-sm ${
      checked ? 'border-blue-300 bg-blue-50 text-blue-800' : 'border-zinc-200 bg-zinc-50 text-zinc-600'
    } ${TAP_ALWAYS}`}>
      <input type="radio" name={name} value={value} checked={checked} onChange={onChange} className="sr-only" />
      <span className={`flex-shrink-0 w-4 h-4 rounded-full border-2 flex items-center justify-center ${
        checked ? 'border-blue-600' : 'border-zinc-300'
      }`}>
        {checked && <span className="w-2 h-2 rounded-full bg-blue-600" />}
      </span>
      {label}
    </label>
  )
}

export function UirShareLinkDialog({
  uirId, open, onOpenChange, canEdit = false, aiReviewHint = false, reviewStatus = null,
}: {
  uirId: string
  open: boolean
  onOpenChange: (v: boolean) => void
  /** Classification axis, computed server-side and threaded down — never re-derive in a child. Defaults false so an unthreaded caller fails closed. */
  canEdit?: boolean
  /** The server-computed UIR review hint (reviewHint('uir_review')): a network hint, never the gate. Off ⇒ no grammar lookup at all. */
  aiReviewHint?: boolean
  /** The UIR's review status. Only a PENDING UIR can carry undecided suggestions, so any other status (or an unthreaded caller) makes no counts call at all. */
  reviewStatus?: string | null
}) {
  const safeRefresh = useSafeRefresh()
  const [days, setDays] = useState<number>(DEFAULT_SHARE_TTL_DAYS)
  const [mode, setMode] = useState<'quick' | 'custom'>('quick')
  const [customDate, setCustomDate] = useState('')
  const [extendDate, setExtendDate] = useState('')
  const [email, setEmail] = useState('')
  const [pending, startTransition] = useTransition()
  // Existing-link lookup: loading / absent / present / error are distinct, and
  // every mutation waits for `settled` (a failed or pending lookup is not "no link").
  const active = useActiveShareLink(open, uirId, () => getActiveUirShareLink(uirId).then((r) =>
    r.ok
      ? { ok: true as const, data: r.data ? { token: r.data.token, url: r.data.url, expires_at: r.data.expires_at, last_seen_at: r.data.last_seen_at } : null }
      : r))
  const link = active.state.status === 'present' ? active.state.link : null
  // U9: undecided AI suggestions on this UIR — reviewers only (canEdit), only while the switch admits them. Information only: it
  // gates NOTHING below (counts route, null on any failure), so every share control keeps its own state.
  const aiPending = useUirPendingForShare(uirId, open && canEdit && aiReviewHint && reviewStatus === 'pending')

  // Bounds for the custom-expiry picker, off the server-computed PHT day (the
  // device-local `setDate` + UTC slice this replaced was a day behind before
  // 08:00 PHT). Advisory only — the server re-checks the expiry.
  const today = useToday()
  const minDate = addDaysPHT(today, 1)
  const maxDate = addDaysPHT(today, MAX_SHARE_TTL_DAYS)
  // Extending must only push the expiry forward — never before the current one.
  const extendMin = link && link.expires_at.slice(0, 10) > minDate ? link.expires_at.slice(0, 10) : minDate

  // Reset the form fields whenever the dialog opens or points at another report.
  // (The link itself is loaded by useActiveShareLink.)
  useEffect(() => {
    if (!open) return
    setEmail('')
    setExtendDate('')
    setCustomDate('')
    setDays(DEFAULT_SHARE_TTL_DAYS)
    setMode('quick')
  }, [open, uirId])

  const expiryLabel = link
    ? new Date(link.expires_at).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium' })
    : null

  const openedLabel = link?.last_seen_at
    ? formatPhtDateTime(new Date(link.last_seen_at), 'medium')
    : null

  function gen() {
    startTransition(async () => {
      const input =
        mode === 'custom' && customDate
          ? { expiresAt: phtDayBoundsUtc(customDate).lteUtc }
          : { days }
      const r = await generateUirShareLink(uirId, { ...input, replacing: link?.token ?? null })
      if (r.ok) {
        active.setLink({ token: r.data.token, url: r.data.url, expires_at: r.data.expires_at, last_seen_at: r.data.last_seen_at })
        setCustomDate('')
        if (r.data.minted) toast.success('Share link created')
        else if (link) toast.info('Someone else just regenerated this link — showing the current one.')
        else toast.info('A link already exists — showing it.')
        await safeRefresh({ startTransition })
      } else {
        toast.error(r.error)
      }
    })
  }
  function copy() {
    if (!link) return
    navigator.clipboard.writeText(link.url).then(
      () => toast.success('Link copied'),
      () => toast.error('Could not copy — select the link and copy it manually.'),
    )
  }
  function revoke() {
    startTransition(async () => {
      const r = await revokeUirShareLink(uirId)
      if (r.ok) { active.setLink(null); setEmail(''); setExtendDate(''); toast.success('Link revoked'); await safeRefresh({ startTransition }) }
      else toast.error(r.error)
    })
  }
  function sendByEmail() {
    startTransition(async () => {
      const r = await emailUirShareLink(uirId, email)
      if (r.ok) { toast.success(`Link sent to ${email.trim()}`); setEmail('') }
      else toast.error(r.error)
    })
  }
  function extend() {
    if (!extendDate) return
    startTransition(async () => {
      const r = await extendUirShareLink(uirId, { expiresAt: phtDayBoundsUtc(extendDate).lteUtc })
      if (r.ok) {
        if (link && r.data.token === link.token) {
          // The dialog repaints from setLink; the page shows only liveness, which extend never changes.
          active.setLink({ ...link, expires_at: r.data.expires_at })
          toast.success('Expiry extended')
        } else {
          // Someone regenerated the link meanwhile: re-run the lookup so the dialog
          // shows the current one. No router.refresh — the re-lookup repaints the dialog.
          active.retry()
          toast.info('This link was changed by someone else — showing the current one.')
        }
        setExtendDate('')
      } else {
        toast.error(r.error)
      }
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Share with client</DialogTitle>
          <DialogDescription>
            A read-only, no-login web link showing this incident to a client. You can revoke it anytime.
          </DialogDescription>
        </DialogHeader>

        {aiPending !== null && (
          <p data-testid="share-ai-pending" role="status" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            {sharePendingText(aiPending)}
          </p>
        )}

        <ShareLinkLookupStatus state={active.state} onRetry={active.retry} />

        {link ? (
          <div className="space-y-3">
            {/* tap-ok: readOnly display field — the Copy button beside it is the real control */}
            <input readOnly value={link.url} className="w-full rounded border border-zinc-300 px-2 py-1.5 text-xs" />
            {expiryLabel && <p className="text-xs text-zinc-500">Expires {expiryLabel}.</p>}
            <div className="flex gap-2">
              <Button onClick={copy} className={`flex-1 ${TAP_ALWAYS}`}>Copy link</Button>
              {canEdit && <Button variant="outline" onClick={gen} disabled={pending || !active.settled} className={TAP_ALWAYS}>Regenerate</Button>}
              {canEdit && <Button variant="destructive" onClick={revoke} disabled={pending || !active.settled} className={TAP_ALWAYS}>Revoke</Button>}
            </div>
            <p className="text-xs text-zinc-500">
              {openedLabel ? `Client opened this on ${openedLabel}.` : 'Not opened yet.'}
            </p>

            {canEdit && (
              <div className="border-t border-zinc-100 pt-3 space-y-2">
                <label htmlFor="uir-share-extend" className="block text-xs font-medium text-zinc-600">Extend expiry</label>
                <div className="flex gap-2 items-center">
                  <input
                    id="uir-share-extend"
                    type="date"
                    min={extendMin}
                    max={maxDate}
                    value={extendDate}
                    onChange={(e) => setExtendDate(e.target.value)}
                    className={`flex-1 rounded border border-zinc-300 px-2 py-1.5 text-base ${TAP_ALWAYS}`}
                  />
                  <Button
                    onClick={extend}
                    disabled={pending || !active.settled || !extendDate}
                    variant="outline"
                    size="sm"
                    className={TAP_ALWAYS}
                  >
                    Extend
                  </Button>
                </div>
              </div>
            )}

            {canEdit && (
              <div className="border-t border-zinc-100 pt-3 space-y-2">
                <label htmlFor="uir-share-email" className="block text-xs font-medium text-zinc-600">Email this link to a client</label>
                <div className="flex gap-2">
                  <input
                    id="uir-share-email"
                    type="email"
                    inputMode="email"
                    placeholder="client@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className={`flex-1 rounded border border-zinc-300 px-2 py-1.5 text-base ${TAP_ALWAYS}`}
                  />
                  <Button onClick={sendByEmail} disabled={pending || !active.settled || !email.trim()} className={TAP_ALWAYS}>Send</Button>
                </div>
                <p className="text-[11px] text-zinc-400">They receive a no-login link to this incident. We&apos;ll tell you if sending fails.</p>
              </div>
            )}
          </div>
        ) : active.state.status !== 'absent' ? null : canEdit ? (
          <div className="space-y-3">
            <div className="flex gap-2 text-sm text-zinc-600">
              <ModeRadio name="create-mode" value="quick" label="Quick" checked={mode === 'quick'} onChange={() => setMode('quick')} />
              <ModeRadio name="create-mode" value="custom" label="Custom date" checked={mode === 'custom'} onChange={() => setMode('custom')} />
            </div>

            {mode === 'quick' ? (
              <label className="flex items-center gap-2 text-sm text-zinc-600">
                Expires in
                <select
                  value={days}
                  onChange={(e) => setDays(Number(e.target.value))}
                  className={`rounded border border-zinc-300 px-2 text-base ${TAP_SELECT_ALWAYS}`}
                >
                  {SHARE_TTL_CHOICES.map((d) => (
                    <option key={d} value={d}>{d} days</option>
                  ))}
                </select>
              </label>
            ) : (
              <div>
                <label htmlFor="uir-share-custom-date" className="block text-xs text-zinc-600 mb-1">Expires on</label>
                <input
                  id="uir-share-custom-date"
                  type="date"
                  min={minDate}
                  max={maxDate}
                  value={customDate}
                  onChange={(e) => setCustomDate(e.target.value)}
                  className={`rounded border border-zinc-300 px-2 py-1.5 text-base w-full ${TAP_ALWAYS}`}
                />
                <p className="text-[11px] text-zinc-400 mt-1">Maximum 1 year from today.</p>
              </div>
            )}

            <Button
              onClick={gen}
              disabled={pending || !active.settled || (mode === 'custom' && !customDate)}
              className={`w-full ${TAP_ALWAYS}`}
            >
              Create share link
            </Button>
          </div>
        ) : (
          <p className="text-sm text-zinc-500">No share link has been created for this incident.</p>
        )}
      </DialogContent>
    </Dialog>
  )
}
