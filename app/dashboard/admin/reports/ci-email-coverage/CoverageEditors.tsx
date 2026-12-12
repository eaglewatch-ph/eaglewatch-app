'use client'

// Inline editors for the CI Email Coverage report's expanded row panels.
// Split out of CoverageClient.tsx (Task 6 code review) once the file crossed
// this directory's own bar (share-links/ keeps every file under ~140 lines).
//
// Client vs site save strategy is DELIBERATELY asymmetric — see the WHY
// comment on ClientEmailEditor.save().

import { useRef, useState } from 'react'
import type { ClientCoverageRow, SiteCoverageRow } from '@/lib/reports/ci-coverage'
import { updateClientCiEmails } from './actions'
import { patchDetachmentFields } from '@/app/dashboard/admin/clients/detachments/maintenance/data-completeness/actions'
import { isLikelyValidEmail, parseEmailList } from '@/lib/reports/incident-recipients'
import type { RemediationPatch } from '@/lib/detachments/remediation'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type SaveState = 'idle' | 'saving' | 'saved' | 'error'

// Shared by all 3 call sites: EditorFooter's own link (a flex child — see
// its `ml-auto` at the call site) and the two !canWrite fallback links
// (standalone lines in a plain `space-y-1` block, not a flex/grid child).
// `md:inline` is required for the latter two to stay byte-identical on
// desktop; on the flex-child site it is a no-op because a flex item's own
// `display` is blockified regardless of what's specified on it (CSS Display
// L3 §2.7) — so one shared string is correct for all three.
const linkCls = cn('inline-flex items-center md:inline text-xs text-blue-600 underline hover:no-underline', TAP_MD)
// Shared with every text input in both editors: greyed + inert while a save
// is in flight, so an admin physically cannot type a change that the
// in-flight request's closure would silently discard on completion.
// Dresses 2 <textarea>s and 1 <input type="email"> only — both take TAP_MD
// (unlike a <select>, so no TAP_SELECT_MD conflict here).
const fieldCls = cn('mt-0.5 w-full rounded border-gray-300 text-base md:text-sm disabled:bg-gray-50 disabled:text-gray-400', TAP_MD)

/**
 * Save button + error/saved status + "Open … page →" link — identical
 * shape in both editors, so it's factored out. The rest of each editor
 * (field layout, validation, diffing) stays separate: they diverge enough
 * (3 textareas with no diffing vs. a textarea+input pair that only patches
 * touched fields) that forcing them into one component would obscure more
 * than it'd save.
 */
function EditorFooter({
  state, error, onSave, href, linkLabel,
}: {
  state: SaveState
  error: string
  onSave: () => void
  href: string
  linkLabel: string
}) {
  return (
    <>
      {state === 'error' && (
        <p role="status" aria-live="polite" aria-atomic="true" className="text-xs text-red-700">{error}</p>
      )}
      <div className="flex items-center gap-3">
        <button type="button" onClick={onSave} disabled={state === 'saving'}
          className={cn('rounded-lg bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50', TAP_MD)}>
          {state === 'saving' ? 'Saving…' : 'Save'}
        </button>
        {state === 'saved' && (
          <span role="status" aria-live="polite" aria-atomic="true" className="text-xs text-emerald-700">Saved ✓</span>
        )}
        <a href={href} className={`ml-auto ${linkCls}`}>{linkLabel}</a>
      </div>
    </>
  )
}

export function ClientEmailEditor({ row, canWrite }: { row: ClientCoverageRow; canWrite: boolean }) {
  const safeRefresh = useSafeRefresh()
  const [recipients, setRecipients] = useState(row.recipients.join(', '))
  const [cc, setCc] = useState(row.cc.join(', '))
  const [bcc, setBcc] = useState(row.bcc.join(', '))
  const [state, setState] = useState<SaveState>('idle')
  const [error, setError] = useState('')
  // Re-entrancy guard: `disabled` on the button only takes effect on the NEXT
  // render/commit, so two clicks/Enter-presses inside the same event-loop
  // tick (fast double-click) can both fire `save()` before React ever paints
  // the disabled state. A ref updates synchronously, so it blocks the second
  // call even when the state update hasn't committed yet.
  const savingRef = useRef(false)
  const companyHref = `/dashboard/admin/clients/companies?client=${row.id}`

  const save = async () => {
    if (savingRef.current) return
    savingRef.current = true
    setState('saving')
    setError('')
    try {
      // Deliberately writes all THREE lists on every save, unlike
      // SiteEmailEditor (which patches only touched fields). Two reasons
      // this asymmetry is intentional rather than an oversight:
      //  1. updateClientCiEmails's signature takes { recipients, cc, bcc }
      //     together — it's an already-reviewed, merged server action
      //     (actions.ts: "the ONE write this page owns"); narrowing it to a
      //     partial update means changing that action, not just this editor.
      //  2. The three lists are always shown and edited together in one
      //     panel (nobody edits just the client's BCC list elsewhere), so
      //     the multi-admin clobber window this could open is materially
      //     smaller than the site editor's: there ISN'T another page that
      //     edits one of these three fields in isolation the way
      //     data-completeness edits a detachment's recipients/email. Inputs
      //     are still disabled while saving (see fieldCls) so at least a
      //     same-editor in-flight edit can never be silently discarded.
      const res = await updateClientCiEmails(row.id, { recipients, cc, bcc })
      // The server answered: a connection-lost toast the user followed is stale. An ok save refreshes below (bare, after a result); a returned
      // error revalidated nothing, so a refresh owed by an earlier rejected save (it may have committed) runs now.
      const refreshOwed = noteServerReached()
      if ('error' in res) { setState('error'); setError(res.error); if (refreshOwed) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT }); return }
      // Re-seed from the same split/trim/filter normalization the server
      // applied, rather than relying on the safe refresh + a remount to
      // reconcile props — the row can stay expanded across the save (no
      // unmount happens), so the useState initializer never re-runs, and
      // without this the textarea would keep showing the un-normalized text
      // the user typed (e.g. "a@x.ph , b@x.ph") instead of what's now stored.
      setRecipients(parseEmailList(recipients).join(', '))
      setCc(parseEmailList(cc).join(', '))
      setBcc(parseEmailList(bcc).join(', '))
      setState('saved')
      void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT }) // recomputes covered flags + header stats server-side
    } catch (err) {
      // The write may have committed before the response was lost: repaint once so the report
      // matches the server, and never show the raw exception text.
      addBreadcrumbLazy('action.rejected', 'ci-email-coverage:save-client')
      setState('error'); setError(actionFailureText(err, 'Save failed — check your connection and try again. The emails may already be saved.'))
      if (!isSignedOutRejection(err)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    } finally {
      savingRef.current = false
    }
  }

  const fields = [
    { label: 'Recipients (To)', value: recipients, set: setRecipients, hint: 'Client addresses every CI email for their sites goes to.' },
    { label: 'Standing CC', value: cc, set: setCc, hint: 'Copied on every send — visible to all recipients.' },
    { label: 'Standing BCC', value: bcc, set: setBcc, hint: 'Blind-copied on every send — hidden from the other recipients.' },
  ]

  if (!canWrite) {
    return (
      <div className="space-y-1 text-xs text-gray-500">
        {fields.map((f) => <p key={f.label}><span className="font-medium">{f.label}:</span> {f.value || '—'}</p>)}
        <p className="text-gray-400">You have read-only access to client data.</p>
        <a href={companyHref} className={linkCls}>Open company page →</a>
      </div>
    )
  }
  return (
    <div className="space-y-2">
      {fields.map((f) => (
        <label key={f.label} className="block text-xs">
          <span className="font-medium text-gray-600">{f.label}</span>
          <textarea rows={1} value={f.value} disabled={state === 'saving'}
            onChange={(e) => { f.set(e.target.value); setState('idle') }}
            placeholder="email@example.com, another@example.com"
            className={fieldCls} />
          <span className="text-gray-400">{f.hint}</span>
        </label>
      ))}
      {row.sitesWithOwnList > 0 && (
        <p className="text-xs text-amber-700">
          {row.sitesWithOwnList} of this company&apos;s sites carry their own recipient list, which overrides the company list at those sites.
        </p>
      )}
      <EditorFooter state={state} error={error} onSave={save} href={companyHref} linkLabel="Open company page →" />
    </div>
  )
}

export function SiteEmailEditor({ row, canWrite }: { row: SiteCoverageRow; canWrite: boolean }) {
  const safeRefresh = useSafeRefresh()
  const initialRecipients = row.ownRecipients.join(', ')
  const initialDetEmail = row.detachmentEmail ?? ''
  const [recipients, setRecipients] = useState(initialRecipients)
  const [detEmail, setDetEmail] = useState(initialDetEmail)
  const [state, setState] = useState<SaveState>('idle')
  const [error, setError] = useState('')
  // Same re-entrancy guard as ClientEmailEditor — see its comment.
  const savingRef = useRef(false)
  // The last value known to be on the server: props at mount, then whatever
  // a successful save actually wrote. `save()` diffs against this to send a
  // PARTIAL patch — only the field(s) the admin actually touched.
  //
  // Why this matters here specifically (and not for the client editor): a
  // detachment's client_email_recipients/email can be written from BOTH this
  // report AND the data-completeness remediation page. Seeding both fields
  // once from props and then always writing both on every save means an
  // admin who only meant to touch one field, after sitting on this row for a
  // while, silently overwrites whatever a different admin fixed on the other
  // page in the meantime. Omitting an untouched field from the patch avoids
  // that — confirmed via validatePatch (lib/detachments/remediation.ts) that
  // a key absent from the patch is genuinely left alone, not cleared: it
  // only lands in the `update` object when the caller includes the key, and
  // the DB update only SETs the columns present in that object.
  const seedRef = useRef({ recipients: initialRecipients, detEmail: initialDetEmail })
  const siteHref = `/dashboard/admin/clients/detachments/${row.id}`

  const save = async () => {
    if (savingRef.current) return
    const recipientsChanged = recipients !== seedRef.current.recipients
    const emailChanged = detEmail !== seedRef.current.detEmail

    // Only validate the email format when it's actually about to be sent —
    // an untouched (possibly already-nonconforming) stored value shouldn't
    // block saving an unrelated recipients-only change.
    if (emailChanged && detEmail.trim() && !isLikelyValidEmail(detEmail.trim())) {
      setState('error'); setError(`Not a valid email: ${detEmail.trim()}`); return
    }

    const patch: RemediationPatch = {}
    if (recipientsChanged) patch.client_email_recipients = parseEmailList(recipients)
    if (emailChanged) patch.email = detEmail.trim() || null

    if (Object.keys(patch).length === 0) {
      // Nothing actually changed — treat as a no-op success rather than
      // round-tripping to the server (which would otherwise reject an empty
      // patch with "Nothing to update").
      setState('saved')
      return
    }

    savingRef.current = true
    setState('saving'); setError('')
    try {
      const res = await patchDetachmentFields(row.id, patch, { revalidate: false })
      const refreshOwed = noteServerReached() // see ClientEmailEditor.save(): ok refreshes below, a returned error repaints only when owed
      if ('error' in res) { setState('error'); setError(res.error); if (refreshOwed) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT }); return }
      // Re-seed (both the visible field AND the diff baseline) from the
      // normalized values actually sent — see the WHY comment on seedRef.
      if (patch.client_email_recipients !== undefined) {
        const normalized = patch.client_email_recipients.join(', ')
        setRecipients(normalized)
        seedRef.current.recipients = normalized
      }
      if (patch.email !== undefined) {
        const normalizedEmail = patch.email ?? ''
        setDetEmail(normalizedEmail)
        seedRef.current.detEmail = normalizedEmail
      }
      setState('saved')
      void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    } catch (e) {
      // The write may have committed before the response was lost: repaint once so the
      // report matches the server, and never show the raw exception text.
      addBreadcrumbLazy('action.rejected', 'ci-email-coverage:save')
      setState('error'); setError(actionFailureText(e, 'Save failed — check your connection and try again. The email may already be saved.'))
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    } finally {
      savingRef.current = false
    }
  }

  // Guidance on what blanking the recipients box does — shown as the
  // placeholder (only visible when the box is empty), phrased for whichever
  // state the site is actually in: already inheriting (show what it
  // inherits) vs. currently overriding (tell them clearing switches it back
  // to inheriting) vs. no client at all (nothing to inherit — generic hint).
  const inheritHint = row.inherited
    ? `Leave empty to keep inheriting: ${row.effectiveRecipients.join(', ')}`
    : row.clientId
      ? `Leave empty to inherit ${row.clientName ?? 'the company'}'s list`
      : null

  if (!canWrite) {
    return (
      <div className="space-y-1 text-xs text-gray-500">
        <p><span className="font-medium">Site recipients:</span> {row.ownRecipients.join(', ') || (row.inherited ? `inherits: ${row.effectiveRecipients.join(', ')}` : '—')}</p>
        <p><span className="font-medium">Detachment email:</span> {row.detachmentEmail ?? '—'}</p>
        <p className="text-gray-400">You have read-only access to client data.</p>
        <a href={siteHref} className={linkCls}>Open site page →</a>
      </div>
    )
  }
  return (
    <div className="space-y-2">
      <label className="block text-xs">
        <span className="font-medium text-gray-600">Site recipient list (overrides the company list for this site)</span>
        <textarea rows={1} value={recipients} disabled={state === 'saving'}
          onChange={(e) => { setRecipients(e.target.value); setState('idle') }}
          placeholder={inheritHint ?? 'email@example.com, another@example.com'}
          className={fieldCls} />
      </label>
      <label className="block text-xs">
        <span className="font-medium text-gray-600">Detachment email (the site&apos;s own mailbox)</span>
        <input type="email" value={detEmail} disabled={state === 'saving'}
          onChange={(e) => { setDetEmail(e.target.value); setState('idle') }}
          className={fieldCls} />
      </label>
      <EditorFooter state={state} error={error} onSave={save} href={siteHref} linkLabel="Open site page →" />
    </div>
  )
}
