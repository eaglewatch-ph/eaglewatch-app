// app/dashboard/settings/NotificationsSection.tsx
'use client'

import { useState, useTransition } from 'react'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { SAVED_THEN_RELOADED_TEXT } from './saveNotes'
import Link from 'next/link'
import { saveNotificationPrefs } from './actions'
import {
  OPTIONAL_NOTIFICATIONS, KIND_LABELS,
  type NotificationKind,
} from '@/lib/guard-requests/types'
import { TAP_ALWAYS, TAP_MD } from '@/lib/ui/tap-target'
import SettingsLoadError from './SettingsLoadError'
import { useLastGoodRead } from './useLastGoodRead'
import ViewingAsNotice from './ViewingAsNotice'

function OrgRulesLink() {
  return (
    <p className="text-xs text-slate-500">
      Organisation-wide rules (who gets which alert) →{' '}
      <Link href="/dashboard/admin/notifications/settings" className={`${TAP_MD} inline-flex items-center font-medium text-blue-700 hover:underline`}>
        Notification rules (organisation)
      </Link>
    </p>
  )
}

type Values = { prefs: Record<string, boolean>; channelEmail: boolean; phone: string | null }

/** The server's values in the form's own shape: optional kinds default ON, the phone is trimmed (empty = null). */
function serverValues(kinds: NotificationKind[], initialPrefs: Record<string, boolean>, initialChannelEmail: boolean, initialPhoneNumber: string | null): Values {
  const prefs: Record<string, boolean> = {}
  for (const kind of kinds) {
    if (!OPTIONAL_NOTIFICATIONS.has(kind)) continue
    prefs[kind] = initialPrefs[kind] !== false // default ON
  }
  return { prefs, channelEmail: initialChannelEmail, phone: initialPhoneNumber?.trim() || null }
}

/**
 * The stateful form. Mounted only after a good read, so its useState
 * initialisers never capture a failed read's defaults (all ON / email ON /
 * empty phone); a later refresh that fixes the read mounts it fresh.
 */
function NotificationsForm({
  ownerId,
  viewingAs,
  kinds,
  initialPrefs,
  initialChannelEmail,
  initialPhoneNumber,
  showOrgRulesLink,
}: {
  ownerId: string
  viewingAs: boolean
  kinds: NotificationKind[]
  initialPrefs: Record<string, boolean>
  initialChannelEmail: boolean
  initialPhoneNumber: string | null
  showOrgRulesLink: boolean
}) {
  // The server's values as this render sees them (the optional kinds default ON). Props only seed the state below and are adopted per field when
  // they change (see the sync block), never read again on a plain re-render, so typing is never clobbered.
  const server = serverValues(kinds, initialPrefs, initialChannelEmail, initialPhoneNumber)
  const [prefs, setPrefs] = useState<Record<string, boolean>>(server.prefs)
  const [channelEmail, setChannelEmail] = useState<boolean>(server.channelEmail)
  const [phoneNumber, setPhoneNumber] = useState<string>(initialPhoneNumber ?? '')
  // What the server holds as far as this tab knows: the values the form loaded with, then the values of the last successful Save or the last fresh
  // props. Save sends only what differs from it, so a stale tab cannot overwrite a switch another tab (or an unsubscribe link) changed since this one loaded.
  const [baseline, setBaseline] = useState<Values>(server)
  const [seenKey, setSeenKey] = useState(() => JSON.stringify(server))
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  const [status, setStatus] = useState<'idle' | 'saved' | 'reloaded' | 'error'>('idle')
  const [errMsg, setErrMsg] = useState<string | null>(null)

  // Fresh server props (revalidatePath after a Save, a safe refresh, another tab's change arriving with them). Adjusted during render, from a
  // serialized key of the last props seen: a field still equal to its baseline was not edited here, so it adopts the new server value; an edited field
  // keeps the user's edit. Either way the baseline moves to the server value, so the next Save diffs against what the server now holds.
  // No shield for the fields an in-flight save sent is needed, because the form is locked while a save is pending (see `pending` below): a sent
  // field differs from the old baseline, so props that land before the save resolves leave it alone and move the baseline to what the server holds (the
  // sent value); a rejected save that the server did commit behaves the same once the recovery refresh lands; one it did not commit changes no props,
  // so the baseline stays and the next Save sends the edit again.
  const key = JSON.stringify(server)
  if (key !== seenKey) {
    setSeenKey(key)
    const nextPrefs: Record<string, boolean> = {}
    for (const kind of Object.keys(server.prefs)) {
      const untouched = prefs[kind] === undefined || prefs[kind] === baseline.prefs[kind]
      nextPrefs[kind] = untouched ? server.prefs[kind] : prefs[kind]
    }
    setPrefs(nextPrefs)
    if (channelEmail === baseline.channelEmail) setChannelEmail(server.channelEmail)
    // The box is overwritten only when the server's phone actually moved: comparing trimmed text alone would strip a space the user is mid-typing.
    if ((phoneNumber.trim() || null) === baseline.phone && server.phone !== baseline.phone) setPhoneNumber(server.phone ?? '')
    setBaseline(server)
  }

  const toggle = (kind: NotificationKind) => {
    setPrefs((p) => ({ ...p, [kind]: !p[kind] }))
    setStatus('idle')
  }

  const onSave = () => {
    setStatus('idle')
    setErrMsg(null)
    // The boxes are locked while `pending`, so what is sent is exactly what the form shows; the baseline becomes exactly this on success.
    const phone = phoneNumber.trim() || null
    const sent: Parameters<typeof saveNotificationPrefs>[1] = {
      prefs: Object.fromEntries(Object.entries(prefs).filter(([kind, on]) => on !== baseline.prefs[kind])),
    }
    if (channelEmail !== baseline.channelEmail) sent.channelEmail = channelEmail
    if (phone !== baseline.phone) sent.phoneNumber = phone
    startTransition(async () => {
      let res: Awaited<ReturnType<typeof saveNotificationPrefs>>
      try {
        res = await saveNotificationPrefs(ownerId, sent)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'settings:notifications:save')
        setStatus('error'); setErrMsg(actionFailureText(e, 'Save failed — check your connection and try again.'))
        // Recovery refresh: the server may have committed the save although the response was lost. It runs while this transition is still open, so
        // React entangles it with it and `pending` (which locks the form and Save) lasts until the refreshed props have rendered. A retry therefore
        // can never diff against a pre-refresh baseline. The refresh goes through useSafeRefresh: it probes the server first (awaited here, inside the
        // transition, so the form stays locked through the probe too) because Next 16 turns a refresh whose own request fails into a hard reload that
        // would throw away the edits. When the server is unreachable nothing is refreshed, a connection-lost toast with Retry appears, the transition
        // ends and the form unlocks with the edits intact. A re-Save from that state is safe: Save sends only the fields that differ from the baseline
        // (unedited fields equal it and are not sent), and if the server did commit the lost save, re-sending those same values is idempotent; the
        // Retry / back-online refresh then moves the baseline to what the server holds.
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        return
      }
      // The action returned (ok or a returned error): the server answered, so a connection-lost toast the user followed ("Save again") is stale.
      // An ok result revalidated the page (fresh props follow), so dropping the owed recovery refresh is safe. A returned error revalidated nothing:
      // if a refresh was owed (the earlier rejected save may have committed) run it now, inside this transition so the form stays locked until the
      // baseline has moved. The server just answered, so this refresh runs its own fresh probe (it never joins one that started before the answer).
      const refreshOwed = noteServerReached()
      if (res.ok) {
        // Fresh props may have landed before or after this point and already moved the baseline of the fields that were NOT sent: build on the
        // latest baseline and overwrite only what was sent, never replace it with the click-time snapshot.
        setBaseline((b) => ({
          prefs: { ...b.prefs, ...sent.prefs },
          channelEmail: sent.channelEmail ?? b.channelEmail,
          phone: sent.phoneNumber !== undefined ? sent.phoneNumber : b.phone,
        }))
        // An owed recovery refresh means an earlier rejected save may have committed and the reload below can show values the user did not pick in
        // this edit: say so instead of a plain "Saved." (#1966).
        setStatus(refreshOwed ? 'reloaded' : 'saved')
      } else {
        setStatus('error'); setErrMsg(res.error ?? 'Save failed')
        if (refreshOwed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      }
    })
  }

  return (
    <div className="space-y-6">
      {/* These toggles are yours alone; who gets which alert organisation-wide is set elsewhere. */}
      {showOrgRulesLink && <OrgRulesLink />}
      {viewingAs && <ViewingAsNotice />}

      {/* Per-kind toggles */}
      <section>
        <h2 className="text-sm font-semibold text-slate-700 mb-2">What you get notified about</h2>
        <div className="space-y-1">
          {kinds.map((kind) => {
            const isOptional = OPTIONAL_NOTIFICATIONS.has(kind)
            const checked = isOptional ? !!prefs[kind] : true
            return (
              <label
                key={kind}
                className={`flex items-center justify-between gap-3 px-3 py-3 rounded-md border ${
                  isOptional ? 'bg-white border-slate-200' : 'bg-slate-50 border-slate-200'
                }`}
              >
                <span className="text-sm text-slate-800">{KIND_LABELS[kind]}</span>
                {isOptional ? (
                  // tap-ok: the wrapping <label> row (px-3 py-3 around a
                  // text-sm line) is already the ~44px tap target and forwards
                  // its click to this checkbox — growing the 16px box itself
                  // would blow it up visually for no reach it doesn't already have.
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggle(kind)}
                    disabled={pending}
                    className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                  />
                ) : (
                  <span className="text-[10px] uppercase tracking-wide font-semibold text-slate-500 bg-slate-200 px-2 py-0.5 rounded">
                    Always on
                  </span>
                )}
              </label>
            )
          })}
        </div>
      </section>

      {/* Channels */}
      <section>
        <h2 className="text-sm font-semibold text-slate-700 mb-2">Delivery channels</h2>
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-3 px-3 py-3 rounded-md border bg-slate-50 border-slate-200">
            <span className="text-sm text-slate-800">In-app</span>
            <span className="text-[10px] uppercase tracking-wide font-semibold text-slate-500 bg-slate-200 px-2 py-0.5 rounded">Always on</span>
          </div>
          <label className="flex items-center justify-between gap-3 px-3 py-3 rounded-md border bg-white border-slate-200">
            <span className="text-sm text-slate-800">Email</span>
            {/* tap-ok: same row-is-the-target shape as the kind toggles above —
                this label is the ~44px tap target and forwards the click. */}
            <input
              type="checkbox"
              checked={channelEmail}
              onChange={() => { setChannelEmail((v) => !v); setStatus('idle') }}
              disabled={pending}
              className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
            />
          </label>
          {(['SMS', 'Viber', 'WhatsApp'] as const).map((label) => (
            <div key={label} className="flex items-center justify-between gap-3 px-3 py-3 rounded-md border bg-slate-50 border-slate-200 opacity-70">
              <span className="text-sm text-slate-500">{label}</span>
              <span className="text-[10px] uppercase tracking-wide font-semibold text-amber-700 bg-amber-100 px-2 py-0.5 rounded">Coming soon</span>
            </div>
          ))}
          <div className="px-3 py-3 rounded-md border bg-white border-slate-200">
            <label className="block text-sm text-slate-800 mb-1" htmlFor="settings-phone">Phone number</label>
            <input
              id="settings-phone"
              type="tel"
              value={phoneNumber}
              onChange={(e) => { setPhoneNumber(e.target.value); setStatus('idle') }}
              disabled={pending}
              placeholder="e.g. +63 917 000 0000"
              className={`w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_ALWAYS} disabled:opacity-60`}
            />
            <p className="mt-1 text-xs text-slate-500">Used for SMS / Viber / WhatsApp once those channels launch.</p>
          </div>
        </div>
      </section>

      <div className="flex items-center justify-end gap-3 pt-2">
        {status === 'saved' && <span className="text-xs text-emerald-700">Saved.</span>}
        {status === 'reloaded' && <span className="text-xs text-slate-700">{SAVED_THEN_RELOADED_TEXT}</span>}
        {status === 'error' && <span className="text-xs text-red-600">{errMsg}</span>}
        <button
          type="button"
          onClick={onSave}
          disabled={pending || viewingAs}
          className={`px-4 py-2 rounded-md bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 disabled:opacity-50 ${TAP_ALWAYS}`}
        >
          {/* After a rejected save the form stays locked through the recovery refresh: that is a check, not a save. */}
          {pending ? (status === 'error' ? 'Checking…' : 'Saving…') : 'Save notification settings'}
        </button>
      </div>
    </div>
  )
}

export default function NotificationsSection({
  ownerId,
  viewingAs = false,
  kinds,
  initialPrefs,
  initialChannelEmail,
  initialPhoneNumber,
  showOrgRulesLink,
  prefsLoadFailed = false,
}: {
  /** The profile id this form was mounted for; the save names it and the server refuses a mismatch. */
  ownerId: string
  /** Viewing as someone else: the server refuses the save, so say so and disable Save. */
  viewingAs?: boolean
  /** The kinds this login can receive (computed on the server by kindsForLogin); the list shows only these. */
  kinds: NotificationKind[]
  initialPrefs: Record<string, boolean>
  initialChannelEmail: boolean
  initialPhoneNumber: string | null
  showOrgRulesLink: boolean
  /** The stored choices could not be read: show a Reload panel, never switches (they would all read ON) or a Save button (it would reset every opt-out). */
  prefsLoadFailed?: boolean
}) {
  // A failed read after the form has mounted (a background focus refresh) keeps the mounted form and its draft; the panel is for a read that never worked.
  const form = useLastGoodRead({ kinds, initialPrefs, initialChannelEmail, initialPhoneNumber }, prefsLoadFailed, ownerId)
  if (!form) {
    return (
      <div className="space-y-6">
        {/* These toggles are yours alone; who gets which alert organisation-wide is set elsewhere. */}
        {showOrgRulesLink && <OrgRulesLink />}
        <SettingsLoadError title="Couldn't load your notification settings." />
      </div>
    )
  }

  return (
    <NotificationsForm
      ownerId={ownerId}
      viewingAs={viewingAs}
      kinds={form.kinds}
      initialPrefs={form.initialPrefs}
      initialChannelEmail={form.initialChannelEmail}
      initialPhoneNumber={form.initialPhoneNumber}
      showOrgRulesLink={showOrgRulesLink}
    />
  )
}
