// app/dashboard/settings/DisplaySection.tsx
'use client'

import { useState, useTransition } from 'react'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { SAVED_THEN_RELOADED_TEXT } from './saveNotes'
import { saveDisplayPrefs } from './actions'
import { TABLE_DENSITIES, type TableDensity } from '@/lib/settings/display-prefs'
import type { LandingOption } from '@/lib/settings/landing-options'
import { TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import SettingsLoadError from './SettingsLoadError'
import { useLastGoodRead } from './useLastGoodRead'
import SidebarSettings from './SidebarSettings'
import ViewingAsNotice from './ViewingAsNotice'

const DENSITY_LABELS: Record<TableDensity, string> = {
  comfortable: 'Comfortable',
  compact: 'Compact',
}

type Values = { landing: string | null; density: TableDensity }

/**
 * The stateful form. Mounted only after a good read, so its useState initialisers never capture a failed read's defaults (role-home landing,
 * comfortable density); a later refresh that fixes the read mounts it fresh.
 */
function DisplayForm({
  ownerId,
  viewingAs,
  initialLandingPath,
  initialDensity,
  landingOptions,
}: {
  ownerId: string
  viewingAs: boolean
  initialLandingPath: string | null
  initialDensity: TableDensity
  landingOptions: LandingOption[]
}) {
  const server: Values = { landing: initialLandingPath ?? null, density: initialDensity }
  const [landingPath, setLandingPath] = useState<string>(initialLandingPath ?? '')
  const [density, setDensity] = useState<TableDensity>(initialDensity)
  // What the server holds as far as this tab knows: the values the form loaded with, then the values of the last successful Save or the last fresh
  // props. Save sends only what differs from it, so a stale tab cannot overwrite a choice another tab changed since this one loaded. (There is no
  // theme picker, so the theme is never sent: the stored value stays as it is.)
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
    if ((landingPath || null) === baseline.landing) setLandingPath(server.landing ?? '')
    if (density === baseline.density) setDensity(server.density)
    setBaseline(server)
  }

  const onSave = () => {
    setStatus('idle'); setErrMsg(null)
    // The controls are locked while `pending`, so what is sent is exactly what the form shows; the baseline becomes exactly this on success.
    const landing = landingPath || null
    const sent: Parameters<typeof saveDisplayPrefs>[1] = {}
    if (landing !== baseline.landing) sent.defaultLandingPath = landing
    if (density !== baseline.density) sent.tableDensity = density
    startTransition(async () => {
      let res: Awaited<ReturnType<typeof saveDisplayPrefs>>
      try {
        res = await saveDisplayPrefs(ownerId, sent)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'settings:display:save')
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
          landing: sent.defaultLandingPath !== undefined ? sent.defaultLandingPath : b.landing,
          density: sent.tableDensity !== undefined ? (sent.tableDensity as TableDensity) : b.density,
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
      {viewingAs && <ViewingAsNotice />}

      {/* Default landing page */}
      <section>
        <h2 className="text-sm font-semibold text-slate-700 mb-1">Default landing page</h2>
        <p className="text-xs text-slate-500 mb-2">Where Eaglewatch takes you right after sign-in.</p>
        <select
          value={landingPath}
          onChange={(e) => { setLandingPath(e.target.value); setStatus('idle') }}
          disabled={pending}
          className={`w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_SELECT_ALWAYS} disabled:opacity-60`}
        >
          <option value="">Default (your home page)</option>
          {landingOptions.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
      </section>

      {/* Table density */}
      <section>
        <h2 className="text-sm font-semibold text-slate-700 mb-1">Table density</h2>
        <p className="text-xs text-slate-500 mb-2">Default row spacing for list/queue tables (saved across devices; you can still toggle per-session from any table&apos;s Columns menu).</p>
        <div className="flex gap-2">
          {TABLE_DENSITIES.map((d) => (
            <button
              key={d}
              type="button"
              onClick={() => { setDensity(d); setStatus('idle') }}
              aria-pressed={density === d}
              disabled={pending}
              className={`px-3 py-2 rounded-md border text-sm ${TAP_ALWAYS} ${
                density === d
                  ? 'border-blue-500 bg-blue-50 text-blue-700 font-medium'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              {DENSITY_LABELS[d]}
            </button>
          ))}
        </div>
      </section>

      {/* Sidebar (acts at once, independent of Save below) */}
      <SidebarSettings />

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
          {pending ? (status === 'error' ? 'Checking…' : 'Saving…') : 'Save display settings'}
        </button>
      </div>
    </div>
  )
}


export default function DisplaySection({
  ownerId,
  viewingAs = false,
  initialLandingPath,
  initialDensity,
  landingOptions,
  displayLoadFailed = false,
}: {
  /** The profile id this form was mounted for; the save names it and the server refuses a mismatch. */
  ownerId: string
  /** Viewing as someone else: the server refuses the save, so say so and disable Save. */
  viewingAs?: boolean
  initialLandingPath: string | null
  initialDensity: TableDensity
  landingOptions: LandingOption[]
  /** The stored choices (or the roles the landing options depend on) could not be read: show a Reload panel, never a form whose Save would write the defaults over the real values. */
  displayLoadFailed?: boolean
}) {
  // A failed read after the form has mounted (a background focus refresh) keeps the mounted form and its draft; the panel is for a read that never worked.
  const form = useLastGoodRead({ initialLandingPath, initialDensity, landingOptions }, displayLoadFailed, ownerId)
  if (!form) return <SettingsLoadError title="Couldn't load your display settings." />
  return <DisplayForm ownerId={ownerId} viewingAs={viewingAs} initialLandingPath={form.initialLandingPath} initialDensity={form.initialDensity} landingOptions={form.landingOptions} />
}
