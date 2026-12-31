'use client'
import { useCallback, useEffect, useId, useMemo, useRef, useState, useTransition } from 'react'
import { useSearchParams } from 'next/navigation'
import { UserPlus } from 'lucide-react'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { SIGNED_OUT_NOTE, isSignedOutRejection } from '@/lib/auth/signed-out'
import { employeeStatusText } from '@/lib/employees'
import { employeeStatusTone } from '@/lib/employee-status-tone'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Progress } from '@/components/ui/progress'
import { StatusChip, type StatusChipProps } from '@/components/ui/status-chip'
import {
  planBulkInvite, filterBulkCandidates, chunkTargets,
  BULK_INVITE_MAX_PER_CALL, INVITE_DISCIPLINE_STATUSES, NO_CLIENT,
  BULK_INVITE_COHORTS, BULK_INVITE_COHORT_LABELS, BULK_INVITE_COHORT_DEFAULT,
  isBulkInviteCohort, OPEN_BULK_INVITE_EVENT, ADMIN_LINK_NOTE,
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
type Target = { employeeId: string; email: string; guardName: string }
/** 'not confirmed': its call or the e-mail provider's answer was lost, the invite may have gone out. 'not sent': never tried, or refused with its whole batch. */
type Outcome = 'sent' | 'failed' | 'not confirmed' | 'not sent'
type ResultRow = BulkInviteResultRow & { outcome: Outcome }

const OUTCOME_CHIPS: Record<Outcome, { word: string } & Pick<StatusChipProps, 'tone' | 'icon'>> = {
  sent: { word: 'Sent', tone: 'success' },
  failed: { word: 'Failed', tone: 'danger' },
  'not confirmed': { word: 'Not confirmed', tone: 'warning', icon: 'attention' },
  'not sent': { word: 'Not sent', tone: 'warning', icon: 'waiting' },
}

const adminLinkText = (n: number) =>
  `${n} of these ${n === 1 ? 'is a supervisor or SA' : 'are supervisors or SAs'}: an admin still has to link ${n === 1 ? 'that login' : 'those logins'} in Manage Users after they sign up.`

const unanswered = (targets: Target[], outcome: 'not confirmed' | 'not sent'): ResultRow[] =>
  targets.map((t) => ({ employeeId: t.employeeId, email: t.email, ok: false, outcome }))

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
  const [results, setResults] = useState<ResultRow[]>([])
  const [fatal, setFatal] = useState<string | null>(null)
  // The run ended on a signed-out call: a page refresh now would leave for the sign-in page.
  const [signedOut, setSignedOut] = useState(false)
  // Words for the alert when the list did not load for a reason the default text would get wrong.
  const [loadError, setLoadError] = useState<string>()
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
  const emailId = useId()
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
  const adminLinkIds = useMemo(
    () => new Set(candidates.filter((c) => c.adminLink).map((c) => c.employeeId)),
    [candidates],
  )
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
        if (cohortGenRef.current === gen) {
          setLoadError(isSignedOutRejection(e) ? actionFailureText(e, '') : undefined)
          setStaleCohort(cohort)
        }
        return
      }
      if (cohortGenRef.current !== gen) return
      if (!r.ok) {
        setLoadError(r.error === 'Not signed in' ? SIGNED_OUT_NOTE : r.error)
        setStaleCohort(cohort)
        return
      }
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
        setLoadError(undefined)
        setStaleCohort(data.cohort)
        loadCohort(data.cohort, gen)
        if (!signedOut) void safeRefresh()
      }
    }
    setOpen(v)
  }

  /** `kept` = rows of the run before that stay on the result line and in the CSV. */
  async function runSend(targets: Target[], kept: ResultRow[] = []) {
    setPhase('sending')
    setFatal(null)
    setSignedOut(false)
    setFailedOnly(false)
    cancelRef.current = false
    setProgress({ done: 0, total: targets.length })
    const acc: ResultRow[] = []
    for (const batch of chunkTargets(targets, BATCH_SIZE)) {
      if (cancelRef.current) break
      let r: Awaited<ReturnType<typeof sendBulkTrainingInvites>>
      try {
        r = await sendBulkTrainingInvites(batch)
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'training:bulk-invite-send')
        setSignedOut(isSignedOutRejection(e))
        setFatal(actionFailureText(e, maybeDoneText('Sending', 'sent')))
        // The call may have landed: these people are neither sent nor safe to retry. A signed-out call never ran.
        if (!isSignedOutRejection(e)) acc.push(...unanswered(batch, 'not confirmed'))
        break
      }
      if (!r.ok) { setFatal(r.error); break } // rate limit / auth — stop the drive, keep partials
      acc.push(...r.results.map((x): ResultRow => ({ ...x, outcome: x.ok ? 'sent' : x.indeterminate ? 'not confirmed' : 'failed' })))
      setProgress({ done: acc.length, total: targets.length })
    }
    // Everyone never tried (stopped by hand, by the limit or by a lost call) is listed too, so the counts add up to the people chosen.
    acc.push(...unanswered(targets.slice(acc.length), 'not sent'))
    setResults([...kept, ...acc])
    setPhase('done')
  }

  function send() {
    void runSend(
      plan.valid.map((v) => ({ ...v, guardName: nameById.get(v.employeeId) ?? '' })),
    )
  }

  function retryFailed() {
    const failed = results.filter((r) => r.outcome === 'failed' && r.employeeId)
    void runSend(
      failed.map((r) => ({
        employeeId: r.employeeId,
        email: r.email,
        guardName: nameById.get(r.employeeId) ?? '',
      })),
      // The other rows stay: replacing them would lose who was sent, their notes and anyone left unsent.
      results.filter((r) => r.outcome !== 'failed'),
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
        { header: 'guard', accessor: (r: ResultRow) => nameById.get(r.employeeId) ?? r.employeeId },
        { header: 'email', accessor: (r: ResultRow) => r.email },
        { header: 'result', accessor: (r: ResultRow) => r.outcome },
        { header: 'error', accessor: (r: ResultRow) => r.error ?? r.note ?? '' },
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

  const count = (outcome: Outcome) => results.filter((r) => r.outcome === outcome).length
  const sentCount = count('sent')
  const failCount = count('failed')
  const notConfirmedCount = count('not confirmed')
  const notSentCount = count('not sent')
  const summary = [
    `${sentCount} sent`,
    `${failCount} failed`,
    notConfirmedCount > 0 ? `${notConfirmedCount} not confirmed` : '',
    notSentCount > 0 ? `${notSentCount} not sent` : '',
  ].filter(Boolean).join(' · ')
  // Guards are linked when they open the invite; a supervisor or SA waits for an admin, so the sender is told.
  const plannedAdminLinks = plan.valid.filter((v) => adminLinkIds.has(v.employeeId)).length
  const sentAdminLinks = results.filter((r) => r.outcome === 'sent' && adminLinkIds.has(r.employeeId)).length
  const shownResults = failedOnly ? results.filter((r) => r.outcome === 'failed') : results
  const checkLabel = cn('flex items-center gap-2 text-xs text-muted-foreground', TAP_MD)
  const checkCell = cn(TAP_ICON_MD, 'inline-flex items-center justify-center gap-2')

  return (
    <>
      <Button type="button" className={cn(TAP_MD)} onClick={() => setOpen(true)}>
        <UserPlus aria-hidden="true" /> Bulk invite
      </Button>

      <Dialog open={open} onOpenChange={handleOpenChange}>
        {/* The child selectors line the shared close button up with the title. */}
        <DialogContent className="flex max-h-[85dvh] w-full max-w-3xl flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl [&>[data-slot=dialog-close]]:top-0 [&>[data-slot=dialog-close]]:right-0.5 md:[&>[data-slot=dialog-close]]:top-3.5 md:[&>[data-slot=dialog-close]]:right-4">
          <DialogHeader className="border-b px-4 py-[13px]">
            <DialogTitle>Invite guards to training</DialogTitle>
          </DialogHeader>

          {phase === 'sending' ? (
            <div className="flex flex-col gap-3 p-6 text-sm">
              <p className="font-medium">
                Sending invites… {progress.done} / {progress.total}
              </p>
              <Progress
                aria-label="Sending invites"
                value={progress.total ? Math.round((progress.done / progress.total) * 100) : 0}
              />
              <p className="text-xs text-muted-foreground">
                Sends run in batches of {BATCH_SIZE}. Keep this tab open — closing it stops the run
                (already-sent invites stay sent).
              </p>
              <div>
                <Button type="button" variant="outline" className={cn(TAP_MD)} onClick={() => { cancelRef.current = true }}>
                  Stop after current batch
                </Button>
              </div>
            </div>
          ) : phase === 'done' ? (
            <div className="flex min-h-0 flex-col">
              <div className="flex flex-wrap items-center gap-3 border-b px-4 py-3 text-sm">
                <p className="font-medium">{summary}</p>
                {fatal && <p className="break-words text-danger-fg">Stopped early: {fatal}</p>}
                {failCount > 0 && (
                  <label className={checkLabel}>
                    {/* tap-ok: the wrapping <label> carries TAP_MD and forwards the tap */}
                    <Checkbox checked={failedOnly} onCheckedChange={(v) => setFailedOnly(v === true)} />
                    Failed only
                  </label>
                )}
                <div className="ml-auto flex flex-wrap gap-2">
                  {failCount > 0 && (
                    <Button type="button" size="sm" variant="outline" className={cn(TAP_MD)} disabled={staleCohort !== null} onClick={retryFailed}>Retry {failCount} failed</Button>
                  )}
                  {results.length > 0 && (
                    <Button type="button" size="sm" variant="outline" className={cn(TAP_MD)} onClick={downloadCsv}>Download CSV</Button>
                  )}
                </div>
                {sentAdminLinks > 0 && (
                  <p className="w-full text-xs text-warning-fg">{adminLinkText(sentAdminLinks)}</p>
                )}
                {notConfirmedCount > 0 && (
                  <p className="w-full text-xs text-muted-foreground">
                    Not confirmed means the invite may have gone out. Close this box to reload the list.
                  </p>
                )}
              </div>
              <ul className="min-h-0 flex-1 space-y-2 overflow-y-auto p-4 text-sm">
                {shownResults.map((r, i) => {
                  const chip = OUTCOME_CHIPS[r.outcome]
                  const detail = r.error ?? r.note
                  return (
                    <li key={i} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="min-w-0 break-words">
                        {nameById.get(r.employeeId) ?? '—'} &middot; {r.email || '—'}
                      </span>
                      <StatusChip tone={chip.tone} icon={chip.icon}>{chip.word}</StatusChip>
                      {detail && (
                        <span className={cn('w-full break-words text-xs', r.outcome === 'failed' ? 'text-danger-fg' : 'text-warning-fg')}>{detail}</span>
                      )}
                    </li>
                  )
                })}
                {shownResults.length === 0 && (
                  <li className="text-muted-foreground">{failedOnly ? 'No failures.' : 'No results.'}</li>
                )}
              </ul>
            </div>
          ) : (
            // On a phone the groups, filters, list and pager scroll as one; from `md` only the list does.
            <div className="flex min-h-0 flex-col overflow-y-auto md:overflow-hidden">
              <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2" role="group" aria-label="Candidate cohort">
                {BULK_INVITE_COHORTS.map((c) => (
                  <Button
                    key={c}
                    type="button"
                    size="sm"
                    variant={data.cohort === c ? 'default' : 'outline'}
                    onClick={() => switchCohort(c)}
                    aria-pressed={data.cohort === c}
                    disabled={loadingCohort}
                    className={cn(TAP_MD, 'h-auto whitespace-normal md:min-h-8')}
                  >
                    {BULK_INVITE_COHORT_LABELS[c]} &middot; {data.counts[c]}
                  </Button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
                <label htmlFor={searchId} className="sr-only">Search candidates</label>
                <Input
                  id={searchId}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search name, email, detachment, position…"
                  className={cn('h-8 w-full text-base md:w-56 md:text-sm', TAP_MD)}
                />
                <select
                  value={client}
                  onChange={(e) => setClient(e.target.value)}
                  className={cn('max-w-full rounded-md border border-input bg-background px-2 text-base md:text-sm', TAP_SELECT_MD, 'md:h-8')}
                  aria-label="Filter by client"
                >
                  <option value="">All clients</option>
                  {clientOptions.map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
                <label className={checkLabel}>
                  {/* tap-ok: the wrapping <label> carries TAP_MD and forwards the tap */}
                  <Checkbox checked={includeDiscipline} onCheckedChange={(v) => setDiscipline(v === true)} />
                  Include AWOL / discipline
                </label>
                {missingEmailCount > 0 && (
                  <label className={checkLabel}>
                    {/* tap-ok: the wrapping <label> carries TAP_MD and forwards the tap */}
                    <Checkbox checked={missingEmailOnly} onCheckedChange={(v) => setMissingEmailOnly(v === true)} />
                    Needs email only ({missingEmailCount})
                  </label>
                )}
                {missingEmailCount > 0 && (
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    onClick={downloadNeedsEmailCsv}
                    className={cn(TAP_MD, 'px-0 text-xs text-link underline')}
                    title="CSV worklist of guards with no usable address (respects current filters) — for supervisors to collect emails in the field"
                  >
                    Export needs-email list
                  </Button>
                )}
                {selectedCount > 0 && (
                  <span className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
                    {selectedCount} selected
                    <Button type="button" variant="ghost" size="sm" className={cn(TAP_MD, 'text-xs underline')} onClick={() => setSel({})}>Clear</Button>
                  </span>
                )}
              </div>

              <div className="p-4 md:min-h-0 md:flex-1 md:overflow-y-auto">
                {loadingCohort || waitingCohort ? (
                  <p className="text-sm text-muted-foreground">Loading…</p>
                ) : staleCohort !== null ? (
                  <LoadFailedAlert what="the people to invite" error={loadError} onRetry={() => switchCohort(staleCohort)} />
                ) : candidates.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    Nobody in this cohort is without an account and without a live invite.
                  </p>
                ) : filtered.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No guards match the current filters.</p>
                ) : (
                  // One list at every width: a table from `md`, stacked rows on a phone.
                  <table className="block w-full text-sm md:table">
                    <thead className="block md:table-header-group">
                      <tr className="block text-left text-xs text-muted-foreground md:table-row">
                        <th className="block pb-1 font-medium md:table-cell md:w-8">
                          <label className={checkCell}>
                            {/* tap-ok: the wrapping <label> is a real 44x44 box and forwards the tap */}
                            <Checkbox
                              checked={allFilteredSelected}
                              onCheckedChange={toggleAllFiltered}
                              aria-label={`Select all ${filtered.length} matching candidates`}
                            />
                            <span className="md:hidden" aria-hidden="true">Select all {filtered.length}</span>
                          </label>
                        </th>
                        <th className="hidden pb-1 font-medium md:table-cell">Guard</th>
                        <th className="hidden pb-1 font-medium md:table-cell">Client</th>
                        <th className="hidden pb-1 font-medium md:table-cell">Email</th>
                      </tr>
                    </thead>
                    <tbody className="block md:table-row-group">
                      {pageRows.map((c) => {
                        const s = sel[c.employeeId]
                        return (
                          <tr key={c.employeeId} className="grid grid-cols-[2.75rem_minmax(0,1fr)] items-start border-t py-1 align-top md:table-row md:py-0">
                            <td className="row-span-3 md:py-1.5 md:align-top">
                              <label className={checkCell}>
                                {/* tap-ok: the wrapping <label> is a real 44x44 box and forwards the tap */}
                                <Checkbox
                                  checked={!!s?.selected}
                                  onCheckedChange={(v) =>
                                    setSel((p) => ({
                                      ...p,
                                      [c.employeeId]: { ...p[c.employeeId], selected: v === true },
                                    }))
                                  }
                                  aria-label={`Select ${c.fullName}`}
                                />
                              </label>
                            </td>
                            <td className="min-w-0 break-words py-1 md:py-1.5 md:pr-3 md:align-top">
                              <div>{c.fullName}</div>
                              <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                                <span className="min-w-0 break-words">
                                  {[c.detachmentName, c.positions.join(', '), c.trackNames.join(', ')]
                                    .filter(Boolean).join(' · ') || '—'}
                                </span>
                                {c.status !== 'on_duty' && (
                                  <StatusChip tone={employeeStatusTone(c.status)} icon="attention">
                                    {employeeStatusText(c.status)}
                                  </StatusChip>
                                )}
                              </div>
                              {c.adminLink && <div className="text-xs text-warning-fg">{ADMIN_LINK_NOTE}</div>}
                            </td>
                            <td className="min-w-0 break-words text-xs text-muted-foreground md:py-1.5 md:pr-3 md:align-top">
                              <span className="md:hidden">Client: </span>{c.clientName ?? '—'}
                            </td>
                            <td className="py-1 md:w-2/5 md:py-1.5 md:align-top">
                              <label htmlFor={`${emailId}-${c.employeeId}`} className="sr-only">E-mail for {c.fullName}</label>
                              <Input
                                id={`${emailId}-${c.employeeId}`}
                                type="email"
                                value={s?.emailOverride ?? c.email ?? ''}
                                placeholder="email@…"
                                className={cn('h-8 w-full text-base md:text-xs', TAP_MD)}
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
                <div className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-2 text-xs text-muted-foreground">
                  <span>
                    {filtered.length} guards &middot; page {page + 1} of {pageCount}
                  </span>
                  <span className="flex gap-2">
                    <Button type="button" size="sm" variant="outline" className={cn(TAP_MD)} disabled={page === 0} onClick={() => setPage((p) => p - 1)}>
                      Prev
                    </Button>
                    <Button type="button" size="sm" variant="outline" className={cn(TAP_MD)} disabled={page >= pageCount - 1} onClick={() => setPage((p) => p + 1)}>
                      Next
                    </Button>
                  </span>
                </div>
              )}
            </div>
          )}

          <DialogFooter className="flex-row flex-wrap items-center justify-end border-t px-4 py-3">
            {phase === 'pick' && plannedAdminLinks > 0 && (
              <p className="w-full text-xs text-warning-fg">{adminLinkText(plannedAdminLinks)}</p>
            )}
            <span className="mr-auto text-xs text-muted-foreground">
              {phase === 'pick'
                ? `${plan.valid.length} ready${plan.invalid.length ? ` · ${plan.invalid.length} need a valid email` : ''}`
                : ''}
            </span>
            {phase === 'done' ? (
              <Button type="button" className={cn(TAP_MD)} onClick={() => handleOpenChange(false)}>Done</Button>
            ) : phase === 'pick' ? (
              <>
                <Button type="button" variant="outline" className={cn(TAP_MD)} onClick={() => handleOpenChange(false)}>
                  Cancel
                </Button>
                <Button type="button" className={cn(TAP_MD)} disabled={plan.valid.length === 0 || staleCohort !== null || loadingCohort || waitingCohort} onClick={send}>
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
