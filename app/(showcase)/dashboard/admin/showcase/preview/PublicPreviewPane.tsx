// app/(showcase)/dashboard/admin/showcase/preview/PublicPreviewPane.tsx
'use client'

import * as React from 'react'
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { setClientLogoPublic } from '@/app/dashboard/admin/clients/companies/logos/actions'
import { markShowcaseAudited } from './actions'
import type { PublicMapPayload } from '@/lib/showcase/aggregate'
import type { AuditDiff } from '@/lib/showcase/audit-diff'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export type ConsentRow = { id: string; name: string; logoPublic: boolean; sectors: string[] }

// How long a confirmed consent value may wait for its props: the revalidated props normally commit within moments. If the row's props never carry it (another admin
// changed it first, or the update matched no row) the overlay would otherwise show it until a full reload, so past this bound the pane re-reads once and retires the
// confirmation only when a fresh `clients` array arrives after that (never on time alone: the pre-write props may be the stale side).
const CONFIRMED_MAX_MS = 10_000

export default function PublicPreviewPane({
  payload, clients, diff,
}: {
  payload: PublicMapPayload
  clients: ConsentRow[]
  diff: AuditDiff
}) {
  // This route group has no dashboard shell: no Toaster, no offline bar, no settler (see app/(showcase)/dashboard/admin/showcase/layout.tsx). So the
  // refreshes are silent (a toast would land in nothing) and a silent call arms no online retry: unreachable = the page stays as it is and an inline
  // "may be out of date" notice with Retry shows until fresh props arrive (any refresh) or the Retry's own refresh runs.
  const safeRefresh = useSafeRefresh()
  // Rows whose consent action is in flight: per row, so one row resolving never unlocks another that is still running.
  const [pending, setPending] = React.useState<ReadonlySet<string>>(() => new Set())
  const setRowPending = (id: string, on: boolean) => setPending((prev) => { const next = new Set(prev); if (on) next.add(id); else next.delete(id); return next })
  const [busy, setBusy] = React.useState(false)
  // The consent the server confirmed, per client. Next resolves the action BEFORE it commits the revalidated route, so the row re-enables on the old
  // `clients` prop for the length of the re-render (h22: paint from the action's response). Retired PER ROW, once that row's own props carry the confirmed
  // value: another row's revalidated props (a new array, this row still at its old value) must neither drop it nor be mistaken for it. Also bounded in time (CONFIRMED_MAX_MS).
  // `recheck` is the `clients` array that was showing when the bound passed and the re-read started: any other array is one that arrived after it.
  type Confirmed = { value: boolean; recheck?: ConsentRow[] }
  const [confirmed, setConfirmed] = React.useState<Readonly<Record<string, Confirmed>>>({})
  const retiring = clients.filter((c) => { const e = confirmed[c.id]; return e && (c.logoPublic === e.value || (e.recheck && e.recheck !== clients)) })
  if (retiring.length > 0) {
    const next = { ...confirmed }
    for (const c of retiring) delete next[c.id]
    setConfirmed(next)
  }
  const latest = React.useRef({ clients, confirmed, payload })
  React.useEffect(() => { latest.current = { clients, confirmed, payload } })
  // One timer per row: a new confirmation replaces the row's previous one, and none outlives the pane.
  const timers = React.useRef(new Map<string, ReturnType<typeof setTimeout>>())
  React.useEffect(() => { const t = timers.current; return () => { for (const h of t.values()) clearTimeout(h); t.clear() } }, [])
  // The payload the admin is looking at is known to be behind the server (a refresh came back 'unreachable'). Valid only for the props it was set on.
  const [stale, setStale] = React.useState<PublicMapPayload | null>(null)
  if (stale && stale !== payload) setStale(null)
  async function refreshPreview() {
    // The payload showing NOW (a timer calls this long after the render that created it): a stale marker set on an older one is cleared at once and drops the Retry.
    const shown = latest.current.payload
    const r = await safeRefresh({ silent: true })
    if (r === 'unreachable') setStale(shown)
    else if (r === 'refreshed') setStale(null)
  }
  const isPublic = (c: ConsentRow) => (c.id in confirmed ? confirmed[c.id].value : c.logoPublic)

  async function toggle(id: string, next: boolean) {
    setRowPending(id, true)
    let res: Awaited<ReturnType<typeof setClientLogoPublic>>
    try {
      res = await setClientLogoPublic(id, next)
    } catch (e) {
      // A rejected call (dropped connection, deploy, signed-out 401) must not leave the row on a disabled '…' (h34). The write may have landed, so unlock, say so
      // and re-read once (never after a signed-out rejection: a session-less refresh redirects to /login). This route has no Toaster, so the note uses the same
      // alert as an `ok:false` result, and the re-read is the pane's silent one.
      addBreadcrumbLazy('action.rejected', 'showcase-preview:toggle')
      setRowPending(id, false)
      alert(actionFailureText(e, maybeDoneText('Update', 'updated')))
      if (!isSignedOutRejection(e)) await refreshPreview()
      return
    }
    if ('error' in res) { setRowPending(id, false); alert(res.error); return }
    setConfirmed((prev) => ({ ...prev, [id]: { value: next } }))
    clearTimeout(timers.current.get(id))
    timers.current.set(id, setTimeout(() => {
      timers.current.delete(id)
      const { clients: shown, confirmed: now } = latest.current
      if (!(id in now) || now[id].value !== next) return // already retired, or replaced by a newer confirmation
      setConfirmed((prev) => (prev[id] && prev[id].value === next ? { ...prev, [id]: { value: next, recheck: shown } } : prev))
      void refreshPreview()
    }, CONFIRMED_MAX_MS))
    // setClientLogoPublic revalidates this route, so its own response repaints payload + diff + consent: no refresh here (a second render, h21).
    setRowPending(id, false)
  }

  async function audit() {
    setBusy(true)
    let res: Awaited<ReturnType<typeof markShowcaseAudited>>
    try {
      res = await markShowcaseAudited()
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'showcase-preview:audit') // see toggle
      setBusy(false)
      alert(actionFailureText(e, maybeDoneText('Mark audited', 'saved')))
      if (!isSignedOutRejection(e)) await refreshPreview()
      return
    }
    if ('error' in res) { setBusy(false); alert(res.error); return }
    // markShowcaseAudited revalidates nothing, so re-read the page here.
    await refreshPreview()
    setBusy(false)
  }

  const consentedSet = new Set(payload.consentedClients.map((c) => c.name))

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-6 text-slate-100">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Public preview</h1>
          <p className="text-sm text-slate-400">Exactly what eaglewatch.ph receives from the public feed. Updated <PhtDateTime value={new Date(payload.updatedAt)} preset="numeric" />.</p>
        </div>
        <div className="flex items-center gap-2">
          <Link href="/dashboard/admin/showcase" className={cn(TAP_ALWAYS, 'inline-flex items-center rounded border border-slate-600 px-3 py-1.5 text-sm hover:bg-slate-800')}>← Showcase</Link>
          <button onClick={audit} disabled={busy} className={cn(TAP_ALWAYS, 'rounded bg-emerald-600 px-3 py-1.5 text-sm font-medium disabled:opacity-50')}>{busy ? 'Saving…' : 'Mark audited'}</button>
        </div>
      </header>

      {stale === payload && (
        <div role="status" className="flex flex-wrap items-center gap-3 rounded border border-amber-500/50 bg-amber-500/10 p-3 text-sm text-amber-200">
          <span>Can't reach the server — this preview may be out of date.</span>
          <button onClick={refreshPreview} className={cn(TAP_ALWAYS, 'rounded border border-amber-400/60 px-2 py-1 text-xs font-medium hover:bg-amber-500/20')}>Retry</button>
        </div>
      )}

      {diff.changed && (
        <div className="rounded border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
          <p className="font-medium text-amber-300">{diff.hasPrev ? 'Changes since your last audit' : 'No prior audit on record — everything below is currently public'}</p>
          <ul className="mt-1 space-y-0.5 text-amber-200/90">
            {diff.addedClients.length > 0 && <li>+ New public clients: {diff.addedClients.join(', ')}</li>}
            {diff.removedClients.length > 0 && <li>− No longer public: {diff.removedClients.join(', ')}</li>}
            {diff.addedCities.length > 0 && <li>+ New cities shown: {diff.addedCities.join(', ')}</li>}
            {diff.removedCities.length > 0 && <li>− Cities no longer shown: {diff.removedCities.join(', ')}</li>}
          </ul>
        </div>
      )}

      <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {([['Sites', payload.stats.sites], ['Cities', payload.stats.cities], ['Clients', payload.stats.clients], ['Guards deployed', payload.stats.guardsDeployed]] as const).map(([label, n]) => (
          <div key={label} className="rounded border border-slate-700 bg-slate-900/60 p-3">
            <div className="text-2xl font-semibold">{n.toLocaleString('en-PH')}</div>
            <div className="text-xs uppercase tracking-wide text-slate-400">{label}</div>
          </div>
        ))}
      </section>

      <section>
        <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-400">Cities shown publicly ({payload.cities.length})</h2>
        <div className="overflow-hidden rounded border border-slate-700">
          <table className="w-full text-sm">
            <thead className="bg-slate-900/60 text-left text-xs uppercase text-slate-400">
              <tr><th className="p-2">City</th><th className="p-2">Sites</th><th className="p-2">Named clients leaked here</th></tr>
            </thead>
            <tbody>
              {payload.cities.map((c) => (
                <tr key={`${c.city}-${c.lat}`} className="border-t border-slate-800">
                  <td className="p-2">{c.city}{c.area ? <span className="text-slate-500"> · {c.area}</span> : null}</td>
                  <td className="p-2">{c.siteCount}</td>
                  <td className="p-2 text-slate-300">{c.clients.length ? c.clients.join(', ') : <span className="text-slate-600">—</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-400">Consent cockpit — flip what's public, preview updates live</h2>
        <div className="overflow-hidden rounded border border-slate-700">
          <table className="w-full text-sm">
            <thead className="bg-slate-900/60 text-left text-xs uppercase text-slate-400">
              <tr><th className="p-2">Client</th><th className="p-2">Sectors</th><th className="p-2">Public?</th></tr>
            </thead>
            <tbody>
              {clients.map((c) => (
                <tr key={c.id} className="border-t border-slate-800">
                  <td className="p-2">{c.name}{consentedSet.has(c.name) && <span className="ml-2 rounded bg-emerald-600/20 px-1.5 py-0.5 text-[10px] text-emerald-300">shown</span>}</td>
                  <td className="p-2 text-slate-400">{c.sectors.length ? c.sectors.join(', ') : <span className="text-slate-600">untagged</span>}</td>
                  <td className="p-2">
                    <button
                      onClick={() => toggle(c.id, !isPublic(c))}
                      disabled={pending.has(c.id)}
                      className={cn(TAP_ALWAYS, `rounded px-2 py-1 text-xs font-medium disabled:opacity-50 ${isPublic(c) ? 'bg-emerald-600' : 'bg-slate-700'}`)}
                    >{pending.has(c.id) ? '…' : isPublic(c) ? 'Public' : 'Private'}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-slate-500">Tip: tagging sectors above (in Clients → Companies) controls which sector page a logo appears on — but a logo only ever appears publicly when it's set Public here.</p>
      </section>
    </div>
  )
}
