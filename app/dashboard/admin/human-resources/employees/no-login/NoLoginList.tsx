'use client'
// The summary, filters, list and group invites of "Employees with no login". The filters live in the URL and the server
// reads them; the ticks are local, and only a ticked person the filters still match is ever sent to.
import { useEffect, useId, useRef, useState } from 'react'
import Link from 'next/link'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Panel } from '@/components/ui/panel'
import { Progress } from '@/components/ui/progress'
import { StatusChip, type StatusChipProps } from '@/components/ui/status-chip'
import { cn } from '@/lib/utils'
import { TAP_ICON_MD, TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { useUrlParams } from '@/lib/use-url-params'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { employeeStatusText, EMPLOYEE_TYPE_LABELS } from '@/lib/employees'
import { employeeStatusTone } from '@/lib/employee-status-tone'
import { BULK_INVITE_MAX_PER_CALL, chunkTargets } from '@/lib/training/bulk-invite'
import {
  emailText, emailUsable, inviteBlock, isDisciplineStatus, planNoLoginInvites,
  INVITE_STATES, INVITE_STATE_LABELS, NO_LOGIN_FILTER_KEYS,
  type DetachmentSummary, type InvitePlan, type NoLoginFilters, type NoLoginRow,
} from '@/lib/employees/no-login'
import { sendBulkTrainingInvites } from '@/app/dashboard/admin/training/dashboard/bulk-invite-actions'

// Same batch as the training dialog: about a second per e-mail, inside one call's time window.
const BATCH_SIZE = Math.min(25, BULK_INVITE_MAX_PER_CALL)
const SUMMARY_SHOWN = 10
// On a phone the summary sits above the list, so it starts shorter.
const SUMMARY_SHOWN_PHONE = 3

type Outcome = 'sent' | 'failed' | 'not confirmed' | 'not sent'
type Result = { employeeId: string; name: string; email: string; outcome: Outcome; detail?: string }

const OUTCOME_CHIPS: Record<Outcome, { word: string } & Pick<StatusChipProps, 'tone' | 'icon'>> = {
  sent: { word: 'Sent', tone: 'success' },
  failed: { word: 'Failed', tone: 'danger' },
  'not confirmed': { word: 'Not confirmed', tone: 'warning', icon: 'attention' },
  'not sent': { word: 'Not sent', tone: 'warning', icon: 'waiting' },
}

const share = (l: DetachmentSummary) => `${Math.round((l.noLogin / l.current) * 100)}%`
const SELECT_CLASS = cn('w-full rounded-md border border-input bg-background px-2 text-base md:h-9 md:w-auto md:max-w-56 md:text-sm', TAP_SELECT_MD)
const checkCell = cn(TAP_ICON_MD, 'inline-flex items-center justify-center gap-2')

function inviteCell(r: NoLoginRow) {
  const block = inviteBlock(r)
  return (
    <span className="break-words">
      {INVITE_STATE_LABELS[r.invite]}
      {r.invite === 'waiting' && r.inviteExpiresAt && <> (expires <PhtDate instant={r.inviteExpiresAt} />)</>}
      {block && <span className="block text-xs text-muted-foreground">{block}</span>}
    </span>
  )
}

export function NoLoginList({
  summary, currentTotal, total, rows, matchingCount, inviteRows, statuses, types, filters, page, pages,
}: {
  summary: DetachmentSummary[]
  currentTotal: number
  /** everyone without a login, before the filters */
  total: number
  /** this page's rows */
  rows: NoLoginRow[]
  matchingCount: number
  /** every matching row when the viewer may send invites, else null */
  inviteRows: NoLoginRow[] | null
  statuses: string[]
  types: NoLoginRow['type'][]
  filters: NoLoginFilters
  page: number
  pages: number
}) {
  const { writeParams } = useUrlParams()
  const safeRefresh = useSafeRefresh()
  const [allDetachments, setAllDetachments] = useState(false)
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set())
  const [confirming, setConfirming] = useState(false)
  const [includeDiscipline, setIncludeDiscipline] = useState(false)
  const [typed, setTyped] = useState<{ id: string; email: string }>({ id: '', email: '' })
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [results, setResults] = useState<Result[] | null>(null)
  const [fatal, setFatal] = useState<string | null>(null)
  // Sent from this screen: left out even if the page has not re-read their invite yet.
  const [sentIds, setSentIds] = useState<ReadonlySet<string>>(new Set())
  const stopRef = useRef(false)
  // Read at once, unlike state: the closing confirm dialog still takes a second click.
  const runningRef = useRef(false)
  const searchId = useId()
  const typedId = useId()
  const sending = progress !== null

  // A closed tab stops the batch loop.
  useEffect(() => {
    if (!sending) return
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault() }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [sending])

  const setFilter = (key: (typeof NO_LOGIN_FILTER_KEYS)[number], value: string) =>
    writeParams((sp) => { if (value) sp.set(key, value); else sp.delete(key); sp.delete('page') })
  const clearFilters = () => writeParams((sp) => { for (const k of NO_LOGIN_FILTER_KEYS) sp.delete(k); sp.delete('page') })
  const goTo = (n: number) => writeParams((sp) => { if (n > 1) sp.set('page', String(n)); else sp.delete('page') })
  const filtered = NO_LOGIN_FILTER_KEYS.some((k) => filters[k])

  // A typed address is for one dialog about one person: it goes with a dismissal or a change of ticks.
  const clearTyped = () => setTyped({ id: '', email: '' })
  const tick = (ids: string[], on: boolean) => {
    clearTyped()
    setTicked((prev) => {
      const next = new Set(prev)
      for (const id of ids) { if (on) next.add(id); else next.delete(id) }
      return next
    })
  }

  const selected = (inviteRows ?? [])
    .filter((r) => ticked.has(r.id))
    .map((r): NoLoginRow => (sentIds.has(r.id) ? { ...r, invite: 'waiting' } : r))
  // One person with no usable address can be given one here, as in the training dialog.
  const typeFor = selected.length === 1 && !emailUsable(selected[0].email) && !inviteBlock(selected[0]) ? selected[0] : null
  // A typed address counts only while its field is shown.
  const plan: InvitePlan = planNoLoginInvites(selected, { includeDiscipline, typedEmail: typeFor ? typed : undefined })
  const disciplineCount = selected.filter((r) => isDisciplineStatus(r.status)).length
  const inviteIds = (inviteRows ?? []).map((r) => r.id)
  const pageAllTicked = rows.length > 0 && rows.every((r) => ticked.has(r.id))

  async function send(targets: InvitePlan['send']) {
    if (runningRef.current) return
    runningRef.current = true
    setConfirming(false)
    setFatal(null)
    setResults(null)
    stopRef.current = false
    setProgress({ done: 0, total: targets.length })
    const out: Result[] = []
    const unanswered = (list: InvitePlan['send'], outcome: Outcome) =>
      list.map((t): Result => ({ employeeId: t.employeeId, name: t.guardName, email: t.email, outcome }))
    let signedOut = false
    for (const batch of chunkTargets(targets, BATCH_SIZE)) {
      if (stopRef.current) break
      let r: Awaited<ReturnType<typeof sendBulkTrainingInvites>>
      try {
        r = await sendBulkTrainingInvites(batch, { rules: 'no-login', includeDiscipline })
      } catch (e) {
        if (isNextRedirect(e)) { runningRef.current = false; return }
        addBreadcrumbLazy('action.rejected', 'employees:no-login-invite')
        signedOut = isSignedOutRejection(e)
        setFatal(actionFailureText(e, maybeDoneText('Sending', 'sent')))
        // The call may have landed: these people are neither sent nor safe to retry. A signed-out call never ran.
        if (!signedOut) out.push(...unanswered(batch, 'not confirmed'))
        break
      }
      if (!r.ok) { setFatal(r.error); break }
      const names = new Map(batch.map((t) => [t.employeeId, t.guardName]))
      out.push(...r.results.map((x): Result => ({
        employeeId: x.employeeId, name: names.get(x.employeeId) ?? '', email: x.email,
        outcome: x.ok ? 'sent' : x.indeterminate ? 'not confirmed' : 'failed', detail: x.error ?? x.note,
      })))
      setProgress({ done: out.length, total: targets.length })
    }
    out.push(...unanswered(targets.slice(out.length), 'not sent'))
    setResults(out)
    setSentIds((prev) => new Set([...prev, ...out.filter((x) => x.outcome === 'sent').map((x) => x.employeeId)]))
    setTicked(new Set())
    clearTyped()
    setProgress(null)
    runningRef.current = false
    if (!signedOut) void safeRefresh()
  }

  const detachmentButton = (l: DetachmentSummary) => (
    <Button type="button" variant="link" onClick={() => setFilter('det', l.id)} aria-pressed={filters.det === l.id}
      className={cn(TAP_MD, 'h-auto min-w-0 justify-start whitespace-normal break-words px-0 text-left font-medium text-link')}>
      {l.name}
    </Button>
  )
  const summaryColumns: RTColumn<DetachmentSummary>[] = [
    { id: 'name', label: 'Detachment', render: detachmentButton },
    { id: 'noLogin', label: 'No login', align: 'right', render: (l) => <span className="tabular-nums">{l.noLogin}</span> },
    { id: 'current', label: 'Current employees', align: 'right', render: (l) => <span className="tabular-nums">{l.current}</span> },
    { id: 'share', label: 'Share with no login', align: 'right', render: (l) => <span className="tabular-nums">{share(l)}</span> },
  ]

  const selectColumn: RTColumn<NoLoginRow> = {
    id: 'select', label: <span className="sr-only">Select</span>, card: 'mainAction',
    render: (r) => (
      <label className={checkCell}>
        {/* tap-ok: the wrapping <label> is a real 44x44 box and forwards the tap */}
        <Checkbox checked={ticked.has(r.id)} disabled={sending} onCheckedChange={(v) => tick([r.id], v === true)} aria-label={`Select ${r.name}`} />
        <span className="md:hidden" aria-hidden="true">Select</span>
      </label>
    ),
  }
  const columns: RTColumn<NoLoginRow>[] = [
    ...(inviteRows ? [selectColumn] : []),
    {
      id: 'name', label: 'Name', card: 'name', thClassName: 'min-w-44',
      render: (r) => <Link href={`/dashboard/admin/human-resources/employees/${r.id}`} className={cn(TAP_MD, 'inline-flex min-w-0 items-center break-words font-medium text-link hover:underline md:inline')}>{r.name}</Link>,
    },
    { id: 'code', label: 'Code', card: 'code', tdClassName: 'whitespace-nowrap', render: (r) => r.code ?? '—', cardRender: (r) => r.code },
    { id: 'type', label: 'Type', render: (r) => EMPLOYEE_TYPE_LABELS[r.type] ?? r.type },
    { id: 'position', label: 'Position', render: (r) => r.position ?? '—' },
    { id: 'detachment', label: 'Detachment', card: 'fact', render: (r) => <span className="break-words">{r.detachment ?? 'No detachment'}</span> },
    {
      id: 'status', label: 'Status', card: 'chip',
      render: (r) => <StatusChip tone={employeeStatusTone(r.status)} icon="attention">{employeeStatusText(r.status)}</StatusChip>,
    },
    { id: 'email', label: 'E-mail', render: (r) => <span className="break-all">{emailText(r.email)}</span> },
    { id: 'invite', label: 'Invite', render: inviteCell },
  ]

  const leftOut = [
    plan.leftOut.noEmail && `${plan.leftOut.noEmail} with no usable e-mail`,
    plan.leftOut.alreadyInvited && `${plan.leftOut.alreadyInvited} already invited`,
    plan.leftOut.discipline && `${plan.leftOut.discipline} on a discipline or AWOL status`,
    plan.leftOut.notByInvite && `${plan.leftOut.notByInvite} who cannot be linked by an invite`,
  ].filter(Boolean).join(', ')

  const count = (o: Outcome) => (results ?? []).filter((r) => r.outcome === o).length
  const resultSummary = (['sent', 'failed', 'not confirmed', 'not sent'] as const)
    .filter((o) => o === 'sent' || o === 'failed' || count(o) > 0)
    .map((o) => `${count(o)} ${o}`).join(' · ')

  const filterSelect = (key: 'det' | 'status' | 'type' | 'invite' | 'email', label: string, all: string, options: [string, string][]) => (
    <select aria-label={label} value={filters[key] ?? ''} onChange={(e) => setFilter(key, e.target.value)} className={SELECT_CLASS}>
      <option value="">{all}</option>
      {options.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
    </select>
  )

  return (
    <div className="space-y-4">
      <Panel title="By detachment">
        <p className="mb-2 text-sm text-muted-foreground">
          {total.toLocaleString('en-US')} of {currentTotal.toLocaleString('en-US')} current employees have no login.
        </p>
        {summary.length === 0 && <EmptyState kind="nothing-yet" message="Every current employee has a login." />}
        {/* One line per detachment on a phone: cards here pushed the list more than a screen down. */}
        <ul className="divide-y divide-border md:hidden">
          {(allDetachments ? summary : summary.slice(0, SUMMARY_SHOWN_PHONE)).map((l) => (
            <li key={l.id} className="flex items-center justify-between gap-3">
              {detachmentButton(l)}
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{l.noLogin} of {l.current} ({share(l)})</span>
            </li>
          ))}
        </ul>
        {summary.length > 0 && (
          <div className="hidden md:block">
            <ResponsiveTable columns={summaryColumns} rows={allDetachments ? summary : summary.slice(0, SUMMARY_SHOWN)} rowKey={(l) => l.id} />
          </div>
        )}
        {summary.length > SUMMARY_SHOWN_PHONE && (
          <Button type="button" variant="outline" className={cn(TAP_MD, 'mt-2', summary.length <= SUMMARY_SHOWN && 'md:hidden')} aria-expanded={allDetachments} onClick={() => setAllDetachments((v) => !v)}>
            {allDetachments ? 'Show the largest only' : `Show all ${summary.length} detachments`}
          </Button>
        )}
      </Panel>

      <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center">
        <form className="flex gap-2" role="search" onSubmit={(e) => {
          e.preventDefault()
          setFilter('q', String(new FormData(e.currentTarget).get('q') ?? '').trim())
        }}>
          <label htmlFor={searchId} className="sr-only">Search by name or guard code</label>
          <Input id={searchId} key={filters.q ?? ''} name="q" defaultValue={filters.q ?? ''} placeholder="Name or guard code" className={cn(TAP_MD, 'text-base md:w-56 md:text-sm')} />
          <Button type="submit" variant="outline" className={TAP_MD}>Search</Button>
        </form>
        {filterSelect('det', 'Filter by detachment', 'All detachments',
          [...summary].sort((a, b) => a.name.localeCompare(b.name)).map((l) => [l.id, l.name]))}
        {filterSelect('status', 'Filter by status', 'All statuses', statuses.map((s) => [s, employeeStatusText(s)]))}
        {filterSelect('type', 'Filter by type', 'All types', types.map((t) => [t, EMPLOYEE_TYPE_LABELS[t] ?? t]))}
        {filterSelect('invite', 'Filter by invite', 'Any invite state', INVITE_STATES.map((s) => [s, INVITE_STATE_LABELS[s]]))}
        {filterSelect('email', 'Filter by e-mail', 'Any e-mail', [['yes', 'Has a usable e-mail'], ['no', 'No usable e-mail']])}
        {filtered && <Button type="button" variant="ghost" className={TAP_MD} onClick={clearFilters}>Clear filters</Button>}
      </div>

      {inviteRows && (
        <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center">
          <Button type="button" variant="outline" className={TAP_MD} disabled={sending || rows.length === 0} onClick={() => tick(rows.map((r) => r.id), !pageAllTicked)}>
            {pageAllTicked ? 'Untick this page' : 'Tick this page'}
          </Button>
          <Button type="button" variant="outline" className={TAP_MD} disabled={sending || inviteIds.length === 0} onClick={() => tick(inviteIds, true)}>
            Tick all {matchingCount} matching
          </Button>
          {selected.length > 0 && (
            <Button type="button" variant="ghost" className={TAP_MD} disabled={sending} onClick={() => { clearTyped(); setTicked(new Set()) }}>Clear ticks</Button>
          )}
          <span className="text-sm text-muted-foreground md:ml-auto">{selected.length} ticked</span>
          <Button type="button" className={TAP_MD} disabled={sending || selected.length === 0} onClick={() => { setIncludeDiscipline(false); setConfirming(true) }}>Send invites</Button>
        </div>
      )}

      {progress && (
        <Panel title="Sending invites">
          <p className="mb-2 text-sm">{progress.done} / {progress.total}. Keep this tab open: closing it stops the run.</p>
          <Progress aria-label="Sending invites" value={progress.total ? Math.round((progress.done / progress.total) * 100) : 0} />
          <Button type="button" variant="outline" className={cn(TAP_MD, 'mt-2')} onClick={() => { stopRef.current = true }}>Stop after current batch</Button>
        </Panel>
      )}

      {results && (
        <Panel title="Invite results" actions={<Button type="button" variant="outline" className={TAP_MD} onClick={() => { setResults(null); setFatal(null) }}>Close results</Button>}>
          <p className="text-sm font-medium" role="status">{resultSummary}</p>
          {fatal && <p className="break-words text-sm text-danger-fg" role="alert">Stopped early: {fatal}</p>}
          {count('not confirmed') > 0 && <p className="text-xs text-muted-foreground">Not confirmed means the invite may have gone out.</p>}
          <ul className="mt-2 max-h-72 space-y-2 overflow-y-auto text-sm">
            {results.map((r) => {
              const chip = OUTCOME_CHIPS[r.outcome]
              return (
                <li key={r.employeeId} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="min-w-0 break-words">{r.name} · {r.email}</span>
                  <StatusChip tone={chip.tone} icon={chip.icon}>{chip.word}</StatusChip>
                  {r.detail && <span className={cn('w-full break-words text-xs', r.outcome === 'failed' ? 'text-danger-fg' : 'text-warning-fg')}>{r.detail}</span>}
                </li>
              )
            })}
          </ul>
        </Panel>
      )}

      <ResponsiveTable columns={columns} rows={rows} rowKey={(r) => r.id} cardVariant="list" page={page}
        emptyState={filtered
          ? <EmptyState kind="no-match" message="Nobody matches these filters." onClearFilters={clearFilters} />
          : <EmptyState kind="nothing-yet" message="Every current employee has a login." />} />
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-sm text-muted-foreground">
        <span>{matchingCount} {filtered ? 'matching' : 'total'}</span>
        <span className="flex items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={page <= 1} onClick={() => goTo(page - 1)} className={TAP_MD}>Prev</Button>
          <span>Page {page} / {pages}</span>
          <Button type="button" size="sm" variant="outline" disabled={page >= pages} onClick={() => goTo(page + 1)} className={TAP_MD}>Next</Button>
        </span>
      </div>

      <ConfirmActionDialog
        open={confirming}
        onOpenChange={(o) => { setConfirming(o); if (!o) clearTyped() }}
        title="Send invites?"
        confirmLabel={`Send ${plan.send.length} invite${plan.send.length === 1 ? '' : 's'}`}
        confirmDisabled={plan.send.length === 0}
        onConfirm={() => void send(plan.send)}
        description={<>
          {plan.send.length} {plan.send.length === 1 ? 'person' : 'people'} will be e-mailed.
          {leftOut && ` Left out: ${leftOut}.`}
          {' '}Each person gets a link valid 7 days and is linked to their record when they open it.
        </>}
      >
        {disciplineCount > 0 && (
          <label className={cn(TAP_MD, 'flex items-center gap-2 text-sm')}>
            {/* tap-ok: the wrapping <label> carries TAP_MD and forwards the tap */}
            <Checkbox checked={includeDiscipline} onCheckedChange={(v) => setIncludeDiscipline(v === true)} />
            Include AWOL / discipline ({disciplineCount})
          </label>
        )}
        {typeFor && (
          <div className="space-y-1">
            <label htmlFor={typedId} className="block break-words text-sm">E-mail for {typeFor.name}</label>
            <Input id={typedId} type="email" className={cn(TAP_MD, 'text-base md:text-sm')}
              value={typed.id === typeFor.id ? typed.email : ''}
              onChange={(e) => setTyped({ id: typeFor.id, email: e.target.value })} />
          </div>
        )}
        {!typeFor && plan.leftOut.noEmail > 0 && (
          <p className="text-xs text-muted-foreground">To type an e-mail for someone, tick only that person.</p>
        )}
      </ConfirmActionDialog>
    </div>
  )
}
