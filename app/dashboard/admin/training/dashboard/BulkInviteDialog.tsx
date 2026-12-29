'use client'
import { useCallback, useEffect, useId, useMemo, useRef, useState, useTransition } from 'react'
import { useSearchParams } from 'next/navigation'
import { UserPlus } from 'lucide-react'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  planBulkInvite, filterBulkCandidates, chunkTargets,
  BULK_INVITE_MAX_PER_CALL, INVITE_DISCIPLINE_STATUSES, NO_CLIENT,
  BULK_INVITE_COHORTS, BULK_INVITE_COHORT_LABELS, BULK_INVITE_COHORT_DEFAULT,
  isBulkInviteCohort, OPEN_BULK_INVITE_EVENT,
  type BulkCandidate, type BulkSelection, type BulkInviteCohort,
} from '@/lib/training/bulk-invite'
import type { BulkInviteCandidateResult } from '@/lib/training/bulk-invite-candidates'
import { toCsv } from '@/lib/csv'
import {
  sendBulkTrainingInvites, fetchBulkInviteCandidates, type BulkInviteResultRow,
} from './bulk-invite-actions'
import { todayPHT } from '@/lib/datetime/pht'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'

const PAGE_SIZE = 50
// Batch size per server-action call: 25 × ~1s (insert + paced Resend send)
// stays comfortably inside the function window; the loop below drains the
// rest. Each call consumes ONE training_bulk_invite rate-limit unit.
const BATCH_SIZE = Math.min(25, BULK_INVITE_MAX_PER_CALL)

type Phase = 'pick' | 'sending' | 'done'

function prettyStatus(s: string): string {
  return s.replace(/_/g, ' ')
}

export default function BulkInviteDialog({ initial }: { initial: BulkInviteCandidateResult }) {
  const safeRefresh = useSafeRefresh()
  const [open, setOpen] = useState(false)
  const [data, setData] = useState(initial)
  const [sel, setSel] = useState<Record<string, BulkSelection>>({})
  const [search, setSearch] = useState('')
  const [client, setClient] = useState('')
  const [includeDiscipline, setIncludeDiscipline] = useState(false)
  const [missingEmailOnly, setMissingEmailOnly] = useState(false)
  const [page, setPage] = useState(0)
  const [phase, setPhase] = useState<Phase>('pick')
  const [progress, setProgress] = useState({ done: 0, total: 0 })
  const [results, setResults] = useState<BulkInviteResultRow[]>([])
  const [fatal, setFatal] = useState<string | null>(null)
  const [failedOnly, setFailedOnly] = useState(false)
  const [loadingCohort, startCohort] = useTransition()
  // True only while a ?invite= deep-link request is parked behind the stream.
  // Drives the "Loading…" area; the cohort buttons stay live (a click wins).
  const [waitingCohort, setWaitingCohort] = useState(false)
  // Bumped by every switchCohort call and by closing the dialog: a request
  // whose generation is no longer current is stale and neither dispatches nor
  // applies (a deep-link request must not overwrite a cohort picked later).
  const cohortGenRef = useRef(0)
  // Set while the list on screen is not current, holding the group that was
  // asked for: its load did not come back. Nothing is sent from such a list,
  // and closing the dialog keeps it.
  const [staleCohort, setStaleCohort] = useState<BulkInviteCohort | null>(null)
  const cancelRef = useRef(false)
  const searchId = useId()
  const searchParams = useSearchParams()
  const { writeParams } = useUrlParams()
  const inviteParam = searchParams.get('invite')
  const appliedInviteRef = useRef<string | null>(null)

  const candidates = data.candidates

  const nameById = useMemo(
    () => new Map(candidates.map((c) => [c.employeeId, c.fullName])),
    [candidates],
  )
  const clientOptions = useMemo(() => {
    const names = new Set<string>()
    let hasNone = false
    for (const c of candidates) {
      if (c.clientName) names.add(c.clientName)
      else hasNone = true
    }
    const sorted = [...names].sort((a, b) => a.localeCompare(b))
    return hasNone ? [...sorted, NO_CLIENT] : sorted
  }, [candidates])

  const filtered = useMemo(
    () => filterBulkCandidates(candidates, { search, clientName: client, includeDiscipline, missingEmailOnly }),
    [candidates, search, client, includeDiscipline, missingEmailOnly],
  )
  const missingEmailCount = useMemo(() => candidates.filter((c) => !c.email).length, [candidates])
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const pageRows = filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)

  // Selection spans ALL candidates (it survives filter changes); the plan is
  // computed over the full set so "Send N" always means every ticked guard.
  const plan = useMemo(() => planBulkInvite(candidates, sel), [candidates, sel])
  const selectedCount = useMemo(
    () => Object.values(sel).filter((s) => s.selected).length,
    [sel],
  )

  const allFilteredSelected =
    filtered.length > 0 && filtered.every((c) => sel[c.employeeId]?.selected)

  useEffect(() => setPage(0), [search, client, includeDiscipline, missingEmailOnly])

  // Warn before navigating away mid-drive — a closed tab stops the batch loop.
  useEffect(() => {
    if (phase !== 'sending') return
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault() }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [phase])

  const resetFilters = useCallback(() => {
    setSel({}); setSearch(''); setClient('')
    setIncludeDiscipline(false); setMissingEmailOnly(false); setPage(0)
  }, [])

  /** Load a group's candidates, unless a later request has superseded `gen`. */
  const loadCohort = useCallback((cohort: BulkInviteCohort, gen: number, onLoaded?: () => void) => {
    startCohort(async () => {
      if (cohortGenRef.current !== gen) return
      let r: Awaited<ReturnType<typeof fetchBulkInviteCandidates>>
      try {
        r = await fetchBulkInviteCandidates(cohort)
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'training:bulk-invite-candidates')
        if (cohortGenRef.current === gen) setStaleCohort(cohort)
        return
      }
      if (cohortGenRef.current !== gen) return
      if (!r.ok) { setStaleCohort(cohort); return }
      setData(r.data)
      setStaleCohort(null)
      onLoaded?.()
    })
  }, [])

  const switchCohort = useCallback((cohort: BulkInviteCohort, opts?: { fromPageLoad?: boolean }) => {
    // Any call supersedes a still-deferred page-load request, even one that
    // turns out to be a no-op below (re-picking the cohort already shown).
    const gen = ++cohortGenRef.current
    setWaitingCohort(false)
    // The cohort shown is loaded again when its list is not current.
    if ((cohort === data.cohort && staleCohort === null) || phase === 'sending') return
    // ids differ between cohorts; a carried-over selection is a mis-send
    const load = () => loadCohort(cohort, gen, resetFilters)
    if (!opts?.fromPageLoad) { load(); return }
    // The ?invite= deep link lands here on page load: not before the page has
    // finished streaming in (lib/ui/stream-settled.ts). The wait is OUTSIDE
    // the transition: an async transition held open keeps every other router
    // update on the page entangled behind it. Clicks never wait.
    setWaitingCohort(true)
    void whenStreamSettled().then(() => {
      if (cohortGenRef.current !== gen) return
      setWaitingCohort(false)
      load()
    })
  }, [data.cohort, staleCohort, phase, loadCohort, resetFilters])

  /** Drop ?invite= once it has been honoured, so a refresh or a back-nav does
   *  not silently re-open the dialog on a cohort the admin already dealt with. */
  const clearInviteParam = useCallback(() => {
    appliedInviteRef.current = null
    if (!searchParams.get('invite')) return
    writeParams((sp) => { sp.delete('invite') })
  }, [searchParams, writeParams])

  // Deep link: ?invite=<cohort> opens the dialog straight onto that cohort.
  // The coverage panel's "No account" shortcut and the employee profile's
  // "no portal account" note both point here, so seeing the number and acting
  // on it is one click apart instead of a hunt through the dialog's tabs.
  useEffect(() => {
    if (!inviteParam || appliedInviteRef.current === inviteParam) return
    appliedInviteRef.current = inviteParam
    setOpen(true)
    switchCohort(isBulkInviteCohort(inviteParam) ? inviteParam : BULK_INVITE_COHORT_DEFAULT, { fromPageLoad: true })
  }, [inviteParam, switchCohort])

  // In-page shortcuts (the coverage panel's "no account" chip) come through
  // here instead of the URL — see OPEN_BULK_INVITE_EVENT for why.
  useEffect(() => {
    const onOpen = (e: Event) => {
      const wanted = (e as CustomEvent<string>).detail
      setOpen(true)
      switchCohort(isBulkInviteCohort(wanted) ? wanted : BULK_INVITE_COHORT_DEFAULT)
    }
    window.addEventListener(OPEN_BULK_INVITE_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_BULK_INVITE_EVENT, onOpen)
  }, [switchCohort])

  function toggleAllFiltered() {
    setSel((p) => {
      const next = { ...p }
      for (const c of filtered) {
        next[c.employeeId] = { ...next[c.employeeId], selected: !allFilteredSelected }
      }
      return next
    })
  }

  function setDiscipline(on: boolean) {
    setIncludeDiscipline(on)
    if (!on) {
      // Deselect rows the toggle just hid — a hidden-but-selected AWOL guard
      // would otherwise ride along invisibly in the send.
      const hidden = new Set(
        candidates
          .filter((c) => (INVITE_DISCIPLINE_STATUSES as readonly string[]).includes(c.status))
          .map((c) => c.employeeId),
      )
      setSel((p) => {
        const next = { ...p }
        for (const id of Object.keys(next)) {
          if (hidden.has(id) && next[id].selected) next[id] = { ...next[id], selected: false }
        }
        return next
      })
    }
  }

  function handleOpenChange(v: boolean) {
    if (!v && phase === 'sending') return // no closing mid-drive
    if (!v) {
      // Closing abandons a still-deferred deep-link request, so it cannot
      // land later over a cohort picked after reopening the dialog.
      const gen = ++cohortGenRef.current
      setWaitingCohort(false)
      setResults([]); resetFilters(); setPhase('pick')
      setFatal(null); setFailedOnly(false)
      clearInviteParam()
      // However the results are closed (Done, X, Escape, outside click), the
      // CURRENT cohort is fetched again: freshly-invited guards now have a
      // live invite (so they drop off) and persisted email overrides show up.
      // The refresh alone would not do it — `data` is client state seeded
      // once from `initial`, so it does not re-adopt a new server prop. Not
      // current from here until the reload lands, so an answer dropped by
      // another close cannot bring the old list back.
      if (phase === 'done') {
        setStaleCohort(data.cohort)
        loadCohort(data.cohort, gen)
        void safeRefresh()
      }
    }
    setOpen(v)
  }

  async function runSend(targets: { employeeId: string; email: string; guardName: string }[]) {
    setPhase('sending')
    setFatal(null)
    setFailedOnly(false)
    cancelRef.current = false
    setProgress({ done: 0, total: targets.length })
    const acc: BulkInviteResultRow[] = []
    for (const batch of chunkTargets(targets, BATCH_SIZE)) {
      if (cancelRef.current) break
      const r = await sendBulkTrainingInvites(batch)
      if (!r.ok) { setFatal(r.error); break } // rate limit / auth — stop the drive, keep partials
      acc.push(...r.results)
      setProgress({ done: acc.length, total: targets.length })
      setResults([...acc])
    }
    setResults(acc)
    setPhase('done')
  }

  function send() {
    void runSend(
      plan.valid.map((v) => ({ ...v, guardName: nameById.get(v.employeeId) ?? '' })),
    )
  }

  function retryFailed() {
    const failed = results.filter((r) => !r.ok && r.employeeId)
    void runSend(
      failed.map((r) => ({
        employeeId: r.employeeId,
        email: r.email,
        guardName: nameById.get(r.employeeId) ?? '',
      })),
    )
  }

  function downloadNeedsEmailCsv() {
    // The HR email-collection worklist: guards with no usable address, under
    // the current search/client/discipline filters so it can be cut per client.
    const rows = filterBulkCandidates(candidates, {
      search, clientName: client, includeDiscipline, missingEmailOnly: true,
    })
    const csv = toCsv(
      [
        { header: 'guard_code', accessor: (c: BulkCandidate) => c.guardCode ?? '' },
        { header: 'guard', accessor: (c: BulkCandidate) => c.fullName },
        { header: 'status', accessor: (c: BulkCandidate) => c.status },
        { header: 'detachment', accessor: (c: BulkCandidate) => c.detachmentName ?? '' },
        { header: 'client', accessor: (c: BulkCandidate) => c.clientName ?? '' },
        { header: 'positions', accessor: (c: BulkCandidate) => c.positions.join('; ') },
        { header: 'assigned_tracks', accessor: (c: BulkCandidate) => c.trackNames.join('; ') },
        { header: 'email_to_collect', accessor: () => '' },
      ],
      rows,
    )
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `guard-invite-needs-email-${todayPHT()}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  function downloadCsv() {
    const csv = toCsv(
      [
        { header: 'guard', accessor: (r: BulkInviteResultRow) => nameById.get(r.employeeId) ?? r.employeeId },
        { header: 'email', accessor: (r: BulkInviteResultRow) => r.email },
        { header: 'result', accessor: (r: BulkInviteResultRow) => (r.ok ? 'sent' : 'failed') },
        { header: 'error', accessor: (r: BulkInviteResultRow) => r.error ?? '' },
      ],
      results,
    )
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `bulk-invite-results-${todayPHT()}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  const sentCount = results.filter((r) => r.ok).length
  const failCount = results.filter((r) => !r.ok).length
  const shownResults = failedOnly ? results.filter((r) => !r.ok) : results

  return (
    <>
      <Button type="button" className={cn(TAP_MD)} onClick={() => setOpen(true)}>
        <UserPlus aria-hidden="true" /> Bulk invite
      </Button>

      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent className="flex max-h-[85dvh] w-full max-w-3xl flex-col overflow-hidden p-0">
          <DialogHeader className="border-b px-4 py-3">
            <DialogTitle>Invite guards to training</DialogTitle>
          </DialogHeader>

          {phase === 'sending' ? (
            <div className="flex flex-col gap-3 p-6 text-sm">
              <p className="font-medium">
                Sending invites… {progress.done} / {progress.total}
              </p>
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200">
                <div
                  className="h-full bg-indigo-600 transition-all"
                  style={{ width: `${progress.total ? Math.round((progress.done / progress.total) * 100) : 0}%` }}
                />
              </div>
              <p className="text-xs text-slate-500">
                Sends run in batches of {BATCH_SIZE}. Keep this tab open — closing it stops the run
                (already-sent invites stay sent).
              </p>
              <div>
                <Button variant="outline" className={cn(TAP_MD)} onClick={() => { cancelRef.current = true }}>
                  Stop after current batch
                </Button>
              </div>
            </div>
          ) : phase === 'done' ? (
            <div className="flex min-h-0 flex-col">
              <div className="flex flex-wrap items-center gap-3 border-b px-4 py-3 text-sm">
                <p className="font-medium">
                  {sentCount} sent &middot; {failCount} failed
                </p>
                {fatal && <p className="text-red-700">Stopped early: {fatal}</p>}
                {failCount > 0 && (
                  <label className={cn('flex items-center gap-1.5 text-xs text-slate-600', TAP_MD)}>
                    {/* tap-ok: native checkbox — the wrapping <label> carries TAP_MD and forwards the tap */}
                    <input type="checkbox" checked={failedOnly} onChange={(e) => setFailedOnly(e.target.checked)} />
                    Failed only
                  </label>
                )}
                <div className="ml-auto flex gap-2">
                  {failCount > 0 && (
                    <Button size="sm" variant="outline" className={cn(TAP_MD)} disabled={staleCohort !== null} onClick={retryFailed}>Retry {failCount} failed</Button>
                  )}
                  {results.length > 0 && (
                    <Button size="sm" variant="outline" className={cn(TAP_MD)} onClick={downloadCsv}>Download CSV</Button>
                  )}
                </div>
              </div>
              <ul className="min-h-0 flex-1 space-y-1 overflow-y-auto p-4 text-sm">
                {shownResults.map((r, i) => (
                  <li key={i} className={r.ok ? 'text-emerald-700' : 'text-red-700'}>
                    {nameById.get(r.employeeId) ?? '—'} &middot; {r.email || '—'}: {r.ok ? 'sent' : r.error}
                  </li>
                ))}
                {shownResults.length === 0 && (
                  <li className="text-slate-500">{failedOnly ? 'No failures.' : 'No results.'}</li>
                )}
              </ul>
            </div>
          ) : (
            <div className="flex min-h-0 flex-col">
              <div className="flex flex-wrap items-center gap-1.5 border-b px-4 py-2" role="group" aria-label="Candidate cohort">
                {BULK_INVITE_COHORTS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => switchCohort(c)}
                    aria-pressed={data.cohort === c}
                    disabled={loadingCohort}
                    className={cn(
                      `rounded-full px-2.5 py-1 text-xs font-medium disabled:opacity-60 ${
                        data.cohort === c
                          ? 'bg-indigo-600 text-white'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                      }`,
                      TAP_MD,
                    )}
                  >
                    {BULK_INVITE_COHORT_LABELS[c]} &middot; {data.counts[c]}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
                <label htmlFor={searchId} className="sr-only">Search candidates</label>
                <Input
                  id={searchId}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search name, email, detachment, position…"
                  className={cn('h-8 w-56 text-sm', TAP_MD)}
                />
                <select
                  value={client}
                  onChange={(e) => setClient(e.target.value)}
                  className={cn('rounded-md border bg-white px-2 text-base md:text-sm', TAP_SELECT_MD, 'md:h-8')}
                  aria-label="Filter by client"
                >
                  <option value="">All clients</option>
                  {clientOptions.map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
                <label className={cn('flex items-center gap-1.5 text-xs text-slate-600', TAP_MD)}>
                  {/* tap-ok: native checkbox — the wrapping <label> carries TAP_MD and forwards the tap */}
                  <input
                    type="checkbox"
                    checked={includeDiscipline}
                    onChange={(e) => setDiscipline(e.target.checked)}
                  />
                  Include AWOL / discipline
                </label>
                {missingEmailCount > 0 && (
                  <label className={cn('flex items-center gap-1.5 text-xs text-slate-600', TAP_MD)}>
                    {/* tap-ok: native checkbox — the wrapping <label> carries TAP_MD and forwards the tap */}
                    <input
                      type="checkbox"
                      checked={missingEmailOnly}
                      onChange={(e) => setMissingEmailOnly(e.target.checked)}
                    />
                    Needs email only ({missingEmailCount})
                  </label>
                )}
                {missingEmailCount > 0 && (
                  <button
                    type="button"
                    onClick={downloadNeedsEmailCsv}
                    className={cn('text-xs text-indigo-600 underline', TAP_MD)}
                    title="CSV worklist of guards with no usable address (respects current filters) — for supervisors to collect emails in the field"
                  >
                    Export needs-email list
                  </button>
                )}
                {selectedCount > 0 && (
                  <span className="ml-auto flex items-center gap-2 text-xs text-slate-600">
                    {selectedCount} selected
                    <button type="button" className={cn('underline', TAP_MD)} onClick={() => setSel({})}>Clear</button>
                  </span>
                )}
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto p-4">
                {loadingCohort || waitingCohort ? (
                  <p className="text-sm text-slate-500">Loading…</p>
                ) : staleCohort !== null ? (
                  <LoadFailedAlert what="the people to invite" onRetry={() => switchCohort(staleCohort)} />
                ) : candidates.length === 0 ? (
                  <p className="text-sm text-slate-500">
                    Nobody in this cohort is without an account and without a live invite.
                  </p>
                ) : filtered.length === 0 ? (
                  <p className="text-sm text-slate-500">No guards match the current filters.</p>
                ) : (
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-xs uppercase text-slate-500">
                        <th className="w-8 pb-1">
                          <label className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center')}>
                            {/* tap-ok: native checkbox — the wrapping <label> is a real 44x44 box and forwards the tap */}
                            <input
                              type="checkbox"
                              checked={allFilteredSelected}
                              onChange={toggleAllFiltered}
                              aria-label={`Select all ${filtered.length} matching candidates`}
                            />
                          </label>
                        </th>
                        <th className="pb-1">Guard</th>
                        <th className="pb-1">Client</th>
                        <th className="pb-1">Email</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pageRows.map((c) => {
                        const s = sel[c.employeeId]
                        const discipline = (INVITE_DISCIPLINE_STATUSES as readonly string[]).includes(c.status)
                        return (
                          <tr key={c.employeeId} className="border-t align-top">
                            <td className="py-1.5">
                              <label className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center')}>
                                {/* tap-ok: native checkbox — the wrapping <label> is a real 44x44 box and forwards the tap */}
                                <input
                                  type="checkbox"
                                  checked={!!s?.selected}
                                  onChange={(e) =>
                                    setSel((p) => ({
                                      ...p,
                                      [c.employeeId]: { ...p[c.employeeId], selected: e.target.checked },
                                    }))
                                  }
                                  aria-label={`Select ${c.fullName}`}
                                />
                              </label>
                            </td>
                            <td className="py-1.5 pr-3">
                              <div>{c.fullName}</div>
                              <div className="text-xs text-slate-500">
                                {[c.detachmentName, c.positions.join(', '), c.trackNames.join(', ')]
                                  .filter(Boolean).join(' · ') || '—'}
                                {c.status !== 'on_duty' && (
                                  <span className={`ml-1.5 rounded px-1 py-px text-[10px] uppercase ${discipline ? 'bg-amber-100 text-amber-800' : 'bg-slate-100 text-slate-600'}`}>
                                    {prettyStatus(c.status)}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="py-1.5 pr-3 text-xs text-slate-600">{c.clientName ?? '—'}</td>
                            <td className="py-1.5">
                              <Input
                                type="email"
                                value={s?.emailOverride ?? c.email ?? ''}
                                placeholder="email@…"
                                className={cn('h-7 text-xs', TAP_MD)}
                                onChange={(e) =>
                                  setSel((p) => ({
                                    ...p,
                                    [c.employeeId]: {
                                      selected: p[c.employeeId]?.selected ?? false,
                                      emailOverride: e.target.value,
                                    },
                                  }))
                                }
                              />
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                )}
              </div>

              {pageCount > 1 && (
                <div className="flex items-center justify-between border-t px-4 py-2 text-xs text-slate-600">
                  <span>
                    {filtered.length} guards &middot; page {page + 1} of {pageCount}
                  </span>
                  <span className="flex gap-2">
                    <Button size="sm" variant="outline" className={cn(TAP_MD)} disabled={page === 0} onClick={() => setPage((p) => p - 1)}>
                      Prev
                    </Button>
                    <Button size="sm" variant="outline" className={cn(TAP_MD)} disabled={page >= pageCount - 1} onClick={() => setPage((p) => p + 1)}>
                      Next
                    </Button>
                  </span>
                </div>
              )}
            </div>
          )}

          <DialogFooter className="border-t px-4 py-3">
            <span className="mr-auto text-xs text-slate-500">
              {phase === 'pick'
                ? `${plan.valid.length} ready${plan.invalid.length ? ` · ${plan.invalid.length} need a valid email` : ''}`
                : ''}
            </span>
            {phase === 'done' ? (
              <Button className={cn(TAP_MD)} onClick={() => handleOpenChange(false)}>Done</Button>
            ) : phase === 'pick' ? (
              <>
                <Button variant="outline" className={cn(TAP_MD)} onClick={() => handleOpenChange(false)}>
                  Cancel
                </Button>
                <Button className={cn(TAP_MD)} disabled={plan.valid.length === 0 || staleCohort !== null || loadingCohort || waitingCohort} onClick={send}>
                  {`Send ${plan.valid.length} invite${plan.valid.length === 1 ? '' : 's'}`}
                </Button>
              </>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
