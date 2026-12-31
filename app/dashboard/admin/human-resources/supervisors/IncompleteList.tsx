'use client'

// The "Incomplete info" list: one row per person, chips that filter, date boxes in the rows and one Save for all of them.
// What was typed stays until it is saved.
import { useState, useTransition } from 'react'
import Link from 'next/link'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { StatusChip } from '@/components/ui/status-chip'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { useSafeRefresh, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { saveIncompleteDates, type IncompleteDates } from './actions'
import {
  isIncomplete, missingAllowance, missingPositionSince, missingSince, topPosition, type IncompletePerson, type IncompleteSite,
} from './incomplete'

const FILTERS = [
  { value: 'all', label: 'All', match: isIncomplete },
  { value: 'since', label: 'No Supervisor since', match: missingSince },
  { value: 'allowance', label: 'Allowance not recorded', match: missingAllowance },
  { value: 'login', label: 'No app login', match: (p: IncompletePerson) => p.noLogin },
  { value: 'position', label: 'No "In this position since"', match: missingPositionSince },
] as const

/** A typed date. `expected` is the "Supervisor since" on file when typing began: a save over anything else is refused. */
type Draft = { value: string; expected?: string | null }

const link = cn(TAP_MD, 'inline-flex items-center text-link hover:underline')
const sinceKey = (p: IncompletePerson) => `since:${p.employeeId}`
const siteKey = (s: IncompleteSite) => `position:${s.periodId}`

export default function IncompleteList({ people, canEdit }: { people: IncompletePerson[]; canEdit: boolean }) {
  const safeRefresh = useSafeRefresh()
  const [filter, setFilter] = useState<(typeof FILTERS)[number]['value']>('all')
  const [search, setSearch] = useState('')
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [editing, setEditing] = useState<ReadonlySet<string>>(new Set())
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const [failure, setFailure] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  const type = (key: string, value: string, current?: string | null) =>
    setDrafts((d) => ({ ...d, [key]: { value, expected: d[key]?.expected === undefined ? current : d[key].expected } }))

  function typedDates(): IncompleteDates {
    const out: IncompleteDates = { since: [], positions: [] }
    for (const p of people) {
      const since = drafts[sinceKey(p)]
      if (since?.value && since.value !== p.supervisorSince) {
        out.since.push({ employeeId: p.employeeId, expected: since.expected === undefined ? p.supervisorSince : since.expected, date: since.value })
      }
      for (const s of p.sites) {
        const value = drafts[siteKey(s)]?.value
        if (value && s.periodId !== null && !s.positionSince) out.positions.push({ periodId: s.periodId, date: value })
      }
    }
    return out
  }

  function save() {
    const typed = typedDates()
    setFailure(null)
    startTransition(async () => {
      try {
        const res = await saveIncompleteDates(typed)
        if ('error' in res) { setFailure(res.error); return }
        const refused = Object.fromEntries(Object.entries(res.results).filter((e): e is [string, string] => e[1] !== null))
        // A refusal stays, with its row, until that date is sent again.
        setErrors((old) => ({ ...Object.fromEntries(Object.entries(old).filter(([key]) => !(key in res.results))), ...refused }))
        // A refused row keeps what was typed. It drops the value it expected, so that a second Save, after the refresh has
        // shown what is on file now, compares with that.
        setDrafts((d) => Object.fromEntries(Object.entries(d).filter(([key]) => res.results[key] !== null)
          .map(([key, draft]) => [key, refused[key] ? { value: draft.value } : draft])))
        if (Object.keys(refused).length > 0) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'supervisors:incomplete-dates')
        setFailure(actionFailureText(e, maybeDoneText('Save', 'saved')))
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      }
    })
  }

  /** Gives up a refused date: what is on file stands. */
  function discard(key: string) {
    const without = <T,>(all: Record<string, T>) => Object.fromEntries(Object.entries(all).filter(([k]) => k !== key))
    setDrafts(without)
    setErrors(without)
  }

  const dateBox = (p: IncompletePerson, key: string, label: string, current?: string | null) => (
    <Input
      type="date"
      aria-label={`${label}, ${p.name ?? '—'}`}
      value={drafts[key]?.value ?? current ?? ''}
      // Locked while a save runs: its answer clears the dates that were sent.
      disabled={!canEdit || pending}
      onChange={(e) => type(key, e.target.value, current)}
      className={cn(TAP_MD, 'w-44 text-base md:text-sm', errors[key] && 'border-danger-fg')}
    />
  )
  const refusal = (key: string) => errors[key] && (
    <div className="mt-1 max-w-64">
      <p role="alert" className="text-xs text-danger-fg">{errors[key]}</p>
      <Button type="button" variant="link" size="sm" className={TAP_MD} disabled={pending} onClick={() => discard(key)}>Discard my date</Button>
    </div>
  )

  function sinceCell(p: IncompletePerson) {
    const key = sinceKey(p)
    const boxed = !p.supervisorSince || editing.has(key) || !!drafts[key]
    if (!boxed) {
      return (
        <span className="inline-flex items-center gap-2">
          <PhtDate ymd={p.supervisorSince!} />
          {canEdit && <Button type="button" variant="link" size="sm" className={TAP_MD} onClick={() => setEditing((s) => new Set(s).add(key))}>Edit</Button>}
        </span>
      )
    }
    return (
      <div>
        {dateBox(p, key, 'Supervisor since', p.supervisorSince)}
        {errors[key] && p.supervisorSince && <p className="mt-1 text-xs text-muted-foreground">On file now: <PhtDate ymd={p.supervisorSince} /></p>}
        {!p.supervisorSince && p.promotedOn && canEdit && (
          <p className="mt-1 text-xs text-muted-foreground">
            Promoted in the app on <PhtDate ymd={p.promotedOn} />.{' '}
            <Button type="button" variant="link" size="sm" className={TAP_MD} disabled={pending} onClick={() => type(key, p.promotedOn!, p.supervisorSince)}>Use this date</Button>
          </p>
        )}
        {refusal(key)}
      </div>
    )
  }

  function positionCell(p: IncompletePerson) {
    const since = drafts[sinceKey(p)]?.value || p.supervisorSince
    return (
      <div className="space-y-2">
        {p.sites.map((s) => (
          <div key={s.detachmentId}>
            {p.sites.length > 1 && <p className="text-xs text-muted-foreground">{s.detachmentName}</p>}
            {s.periodId === null ? '—' : s.positionSince ? (
              <>
                <PhtDate ymd={s.positionSince} />
                {/* Someone else filled it first: a date on file is not edited here, so the refused one is only shown. */}
                {errors[siteKey(s)] && drafts[siteKey(s)]?.value && (
                  <p className="mt-1 text-xs text-muted-foreground">You typed <PhtDate ymd={drafts[siteKey(s)].value} /></p>
                )}
                {refusal(siteKey(s))}
              </>
            ) : (
              <>
                {dateBox(p, siteKey(s), `In this position since at ${s.detachmentName}`)}
                {canEdit && since && (
                  <Button type="button" variant="link" size="sm" className={TAP_MD} disabled={pending} onClick={() => type(siteKey(s), since)}>Same as Supervisor since</Button>
                )}
                {refusal(siteKey(s))}
              </>
            )}
          </div>
        ))}
      </div>
    )
  }

  const person = (p: IncompletePerson) => (
    <Link href={`/dashboard/admin/human-resources/employees/${p.employeeId}`} className={cn(TAP_MD, 'inline-flex items-center break-words font-medium hover:underline')}>
      {p.name ?? '—'}
    </Link>
  )
  const placed = (p: IncompletePerson) => `${topPosition(p)} · ${p.sites.map((s) => s.detachmentName).join(', ')}`

  const missingChips = (p: IncompletePerson) => isIncomplete(p) && (
    <span className="flex flex-wrap gap-1">
      {missingSince(p) && <StatusChip tone="warning" icon="attention">Supervisor since</StatusChip>}
      {missingAllowance(p) && <StatusChip tone="warning" icon="attention">Allowance</StatusChip>}
      {p.noLogin && <StatusChip tone="warning" icon="attention">App login</StatusChip>}
    </span>
  )
  const fixLinks = (p: IncompletePerson) => (missingAllowance(p) || p.noLogin) && (
    <>
      {p.sites.filter((s) => s.allowanceMissing).map((s) => (
        <Link key={s.detachmentId} href={`/dashboard/admin/clients/detachments/${s.detachmentId}?tab=supervisors`} className={cn(link, 'block text-xs')}>
          Record it on the detachment{p.sites.length > 1 ? ` (${s.detachmentName})` : ''}
        </Link>
      ))}
      {p.noLogin && <Link href="/dashboard/admin/users" className={cn(link, 'block text-xs')}>Set up a login</Link>}
    </>
  )

  const columns: RTColumn<IncompletePerson>[] = [
    {
      id: 'person', label: 'Person', card: 'name', thClassName: 'min-w-44',
      render: (p) => <>{person(p)}<p className="text-xs text-muted-foreground">{placed(p)}</p></>,
      cardRender: person,
    },
    { id: 'placed', label: 'Position and detachment', card: 'fact', tableHidden: true, render: placed },
    {
      // On a card the chips are on the face (one chip slot holds all three) and Details keeps the links.
      id: 'missing', label: 'Missing', cardLabel: 'To fix', hideWhenEmpty: true,
      render: (p) => <div className="space-y-1">{missingChips(p)}{fixLinks(p)}</div>,
      cardRender: fixLinks,
    },
    { id: 'missing-chips', label: 'Missing', card: 'chip', tableHidden: true, render: missingChips },
    { id: 'joined', label: 'In Eaglewatch since', tdClassName: 'whitespace-nowrap', render: (p) => (p.joinedOn ? <PhtDate ymd={p.joinedOn} /> : '—') },
    { id: 'since', label: 'Supervisor since', render: sinceCell },
    { id: 'position', label: 'In this position since', render: positionCell },
  ]

  const q = search.trim().toLowerCase()
  const match = FILTERS.find((f) => f.value === filter)!.match
  // A row with a refused date is shown whatever the filter: the next Save sends what it holds.
  const held = (p: IncompletePerson) => [sinceKey(p), ...p.sites.map(siteKey)].some((key) => errors[key] && drafts[key])
  const shown = people.filter((p) => held(p) || (match(p)
    && (!q || [p.name, p.code, ...p.sites.map((s) => s.detachmentName)].some((v) => v?.toLowerCase().includes(q)))))
  // A refusal whose period or person is no longer listed has nowhere to show, so it does not hold the warning up.
  const unsaved = people.some((p) => [sinceKey(p), ...p.sites.map(siteKey)].some((key) => errors[key]))
  const typed = typedDates()
  const count = typed.since.length + typed.positions.length

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filter by what is missing">
        {FILTERS.map((f) => (
          <Button key={f.value} type="button" size="sm" variant={filter === f.value ? 'default' : 'outline'} className={TAP_MD} aria-pressed={filter === f.value} onClick={() => setFilter(f.value)}>
            {f.label} <span className="tabular-nums">{people.filter(f.match).length.toLocaleString('en-PH')}</span>
          </Button>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Input aria-label="Search" placeholder="Search name, code or detachment" value={search} onChange={(e) => setSearch(e.target.value)} className={cn(TAP_MD, 'w-full max-w-sm text-base md:text-sm')} />
        {canEdit && <Button type="button" className={TAP_MD} disabled={pending || count === 0} onClick={save}>{pending ? 'Saving…' : 'Save dates'}</Button>}
      </div>
      {failure && <p role="alert" className="text-sm text-danger-fg">{failure}</p>}
      {unsaved && <p className="text-sm text-danger-fg">Some dates were not saved. What you typed is still here.</p>}
      <ResponsiveTable
        columns={columns}
        rows={shown}
        rowKey={(p) => p.employeeId}
        cardVariant="list"
        cardDetails={{
          open: (p) => open.has(p.employeeId),
          onToggle: (p) => setOpen((s) => { const next = new Set(s); if (!next.delete(p.employeeId)) next.add(p.employeeId); return next }),
        }}
        emptyState={people.some(isIncomplete)
          ? <EmptyState kind="no-match" message="Nobody matches." onClearFilters={() => { setSearch(''); setFilter('all') }} />
          : <EmptyState kind="nothing-yet" message="No gaps to fill in." />}
      />
    </div>
  )
}
