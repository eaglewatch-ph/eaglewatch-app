'use client'
// Settings > AI grammar > "Pilot testers" (#2546): accounts that get every 'pilot' switch besides super admins. Guard-only filing
// forms (UIR filing) can never be opened by a super admin, so without this list pilot could never run there. Plain data in; the
// server actions re-validate everything and gate on super admin. The actions return the fresh list, so no page refresh is needed.
// The list is not revalidated, and the tab remounts on every tab switch, so it re-reads the roster when it opens; a rejected
// add/remove (the write may have landed) and the Retry button re-read it too. A failed read keeps the last confirmed list and says so.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { PilotTester, PilotTesterRead } from '@/lib/ai-grammar/settings'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { addAiGrammarPilotTester, removeAiGrammarPilotTester, loadAiGrammarPilotTesters } from './actions'

const RETRY_TEXT = 'Could not reach the server. Check your connection and try again; the change may already be saved.'
const MAX_MATCHES = 8

export type PilotCandidate = { userId: string; email: string; fullName: string | null; roles: string[] }

export default function AiGrammarPilotTesters({ roster: initial, candidates }: { roster: PilotTesterRead; candidates: PilotCandidate[] }) {
  // stale: the last read failed, so `testers` is the last CONFIRMED list (empty = unknown), never proof of "no testers".
  const [{ testers, stale }, setRoster] = useState({ testers: initial.testers, stale: initial.unavailable })
  const version = useRef(0) // bumped by every applied roster, so a slower re-read cannot overwrite a newer one
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState<string | null>(null)

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return []
    const taken = new Set(testers.map((t) => t.userId))
    return candidates
      .filter((c) => !taken.has(c.userId) && `${c.fullName ?? ''} ${c.email} ${c.roles.join(' ')}`.toLowerCase().includes(q))
      .slice(0, MAX_MATCHES)
  }, [candidates, testers, query])

  const apply = useCallback((read: PilotTesterRead) => {
    version.current += 1
    setRoster((prev) => (read.unavailable ? { testers: prev.testers, stale: true } : { testers: read.testers, stale: false }))
  }, [])

  // Re-reads the roster; a failed read (rejected or returned error) marks the list stale: it may predate changes made before a remount.
  const reload = useCallback(async () => {
    const seen = version.current
    try {
      const r = await loadAiGrammarPilotTesters()
      if (version.current !== seen) return
      if (r.roster) apply(r.roster)
      else setRoster((prev) => ({ ...prev, stale: true }))
    } catch {
      setRoster((prev) => ({ ...prev, stale: true }))
    }
  }, [apply])

  useEffect(() => { void reload() }, [reload])

  async function run(key: string, step: string, call: () => Promise<{ error?: string; roster?: PilotTesterRead }>, done: string, onOk?: () => void) {
    if (busy !== null) return
    setBusy(key)
    try {
      const r = await call()
      if (r.error) { toast.error(r.error); return }
      if (r.roster) apply(r.roster)
      onOk?.()
      toast.success(done)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', `ai-grammar-pilot-testers:${step}`)
      toast.error(actionFailureText(e, RETRY_TEXT))
      if (!isSignedOutRejection(e)) void reload() // the write may have landed: re-read what the list really is
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="rounded-lg border border-gray-200 bg-white p-5 space-y-3" aria-labelledby="ai-grammar-testers-heading">
      <div>
        <h3 id="ai-grammar-testers-heading" className="text-sm font-semibold text-gray-800">Pilot testers</h3>
        <p className="text-xs text-gray-500">
          Super admins and the accounts below get every switch that is set to pilot. Use it to try a filing form that super admins cannot open.
        </p>
      </div>
      <p role="note" className="rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-900">
        Pick testers outside McDo stores: a test UIR at a McDo store can be sent to McDo&apos;s form.
      </p>

      {stale && (
        <p role="alert" className="flex flex-wrap items-center gap-2 rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-900">
          {testers.length === 0
            ? 'The pilot tester list could not be loaded, so it is not known who is on it.'
            : 'The list below could not be refreshed and may be out of date.'}
          <button type="button" disabled={busy !== null} onClick={() => void reload()} className={cn('rounded border border-amber-300 bg-white px-2 py-1 text-amber-900 disabled:opacity-60', TAP_MD)}>
            Retry
          </button>
        </p>
      )}

      {testers.length === 0 ? (
        !stale && <p className="text-xs text-gray-500">No pilot testers yet.</p>
      ) : (
        <ul className="divide-y divide-gray-100 rounded-md border border-gray-200">
          {testers.map((t) => (
            <li key={t.userId} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
              <span>
                <span className="font-medium text-gray-800">{t.fullName ?? t.email}</span>
                {t.fullName && <span className="ml-2 text-xs text-gray-500">{t.email}</span>}
              </span>
              <button
                type="button" disabled={busy !== null}
                aria-label={`Remove ${t.fullName ?? t.email} from pilot testers`}
                onClick={() => void run(`rm:${t.userId}`, 'remove', () => removeAiGrammarPilotTester(t.userId), 'Tester removed.')}
                className={cn('rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-60', TAP_MD)}
              >
                {busy === `rm:${t.userId}` ? 'Removing…' : 'Remove'}
              </button>
            </li>
          ))}
        </ul>
      )}

      <div>
        <label htmlFor="ai-grammar-tester-search" className="block text-xs text-gray-500 mb-1">Add a tester</label>
        <input
          id="ai-grammar-tester-search" type="text" value={query} onChange={(e) => setQuery(e.target.value)}
          placeholder="Type a name, email, or role…" autoComplete="off"
          className={cn('w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm', TAP_MD)}
        />
        {query.trim() !== '' && (
          matches.length === 0 ? (
            <p className="mt-2 text-xs text-gray-500">No accounts match.</p>
          ) : (
            <ul className="mt-2 divide-y divide-gray-100 rounded-md border border-gray-200">
              {matches.map((c) => (
                <li key={c.userId} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                  <span>
                    <span className="font-medium text-gray-800">{c.fullName ?? c.email}</span>
                    {c.fullName && <span className="ml-2 text-xs text-gray-500">{c.email}</span>}
                    <span className="ml-2 text-xs text-gray-400">{c.roles.join(', ')}</span>
                  </span>
                  <button
                    type="button" disabled={busy !== null}
                    aria-label={`Add ${c.fullName ?? c.email} as a pilot tester`}
                    onClick={() => void run(`add:${c.userId}`, 'add', () => addAiGrammarPilotTester(c.userId), 'Tester added.', () => setQuery(''))}
                    className={cn('rounded bg-gray-900 px-2 py-1 text-xs text-white disabled:opacity-60', TAP_MD)}
                  >
                    {busy === `add:${c.userId}` ? 'Adding…' : 'Add'}
                  </button>
                </li>
              ))}
            </ul>
          )
        )}
      </div>
    </div>
  )
}
