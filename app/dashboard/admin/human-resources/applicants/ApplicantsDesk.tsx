'use client'

// app/dashboard/admin/human-resources/applicants/ApplicantsDesk.tsx
//
// HR's Applicants page: today's line, another day, and everyone still open. The server page hands over plain rows; every
// write goes through `useApplicantWrite`, which refreshes the page after every answer.

import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import QueuePageShell from '@/components/admin/queue-page/QueuePageShell'
import type { SectionPayload, StatusTaxonomyEntry } from '@/components/admin/queue-page/types'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { LinkTabs } from '@/components/ui/link-tabs'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PageHeading } from '@/components/ui/page-heading'
import { Panel } from '@/components/ui/panel'
import { formatLineNumber } from '@/lib/applicants/copy'
import { OPEN_PAGE_SIZE, type DayCounts, type DayRow, type OpenRow } from '@/lib/applicants/load'
import { refusalText, type HrRefusal } from '@/lib/applicants/refusals'
import { STAGE_KEYS, STAGE_LABELS, type StageKey } from '@/lib/applicants/types'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { phtDateOf } from '@/lib/datetime/pht'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { readStorage, writeStorage } from '@/lib/safe-storage'
import { startBackoffPoll } from '@/lib/ui/backoff-poll'
import { actionFailureText, loadFailedText, maybeDoneText } from '@/lib/ui/failure-text'
import { focusFirstAvailable } from '@/lib/ui/focus-fallback'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { callApplicant, callNextApplicant, readLineVersion, searchApplicants, type ActionResult, type WriteReply } from './actions'
import AddApplicantDialog from './AddApplicantDialog'
import ApplicantFile from './ApplicantFile'
import LineSettingsDialog from './LineSettingsDialog'
import {
  APPLICANTS_PATH,
  dayColumns,
  dayMobileFields,
  openColumns,
  openMobileFields,
  shellConfig,
  STAGE_SECTIONS,
  stageSections,
  type ApplicantsView,
  type DayListOptions,
  type ShellParts,
} from './applicants-config'

const MY_TABLE_KEY = 'ewi.applicants.myTable'
const POLL_MS = 15_000
const OPEN_SECTION: StatusTaxonomyEntry = {
  id: 'all', label: 'Applicants', tone: 'info', definition: 'Applicants', selectable: false, emptyTitle: 'No applicants',
}

export type WriteAnswer<T> =
  | { ok: true; data: { result: 'ok' } & T }
  | { ok: false; text: string; refusal?: HrRefusal; uncertain?: boolean }

/**
 * One write at a time. The actions do not revalidate, so the page is refreshed once after every answer, a refusal and a
 * lost answer included. Null: another write is still running.
 */
function useApplicantWrite() {
  const safeRefresh = useSafeRefresh()
  const running = useRef(false)
  const [busy, setBusy] = useState(false)
  const run = useCallback(
    async <T extends object>(
      words: { verb: string; done: string },
      call: () => Promise<ActionResult<WriteReply<T>>>,
    ): Promise<WriteAnswer<T> | null> => {
      if (running.current) return null
      running.current = true
      setBusy(true)
      try {
        const res = await call()
        noteServerReached()
        void safeRefresh()
        if ('error' in res) return { ok: false, text: res.error, uncertain: res.uncertain }
        const data = res.data
        if (data.result !== 'ok') return { ok: false, text: refusalText(data as HrRefusal), refusal: data as HrRefusal }
        return { ok: true, data: data as { result: 'ok' } & T }
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'applicants:write')
        if (!isSignedOutRejection(e)) void safeRefresh()
        return { ok: false, text: actionFailureText(e, maybeDoneText(words.verb, words.done)), uncertain: true }
      } finally {
        running.current = false
        setBusy(false)
      }
    },
    [safeRefresh],
  )
  return { run, busy }
}

export type RunWrite = ReturnType<typeof useApplicantWrite>['run']

/**
 * The 15-second check of today's page. A changed day or version refreshes once; while a file or dialog is open the refresh
 * waits and runs on closing, so fresh rows never land under what someone is typing.
 */
function useLineFreshness(on: boolean, today: string, version: string | null, overlayOpen: boolean) {
  const safeRefresh = useSafeRefresh()
  const [stale, setStale] = useState(false)
  const known = useRef({ day: today, version })
  const owed = useRef(false)
  const open = useRef(overlayOpen)

  useEffect(() => {
    known.current = { day: today, version }
    owed.current = false
  }, [today, version])

  const flush = useCallback(async () => {
    if (!owed.current || open.current) return
    owed.current = false
    const result = await safeRefresh({ silent: true, skipIf: () => open.current })
    if (result !== 'refreshed') owed.current = true
  }, [safeRefresh])

  useEffect(() => {
    open.current = overlayOpen
    if (!overlayOpen) void flush()
  }, [overlayOpen, flush])

  useEffect(() => {
    if (!on) return
    return startBackoffPoll({
      baseMs: POLL_MS,
      onStaleChange: setStale,
      run: async () => {
        const res = await readLineVersion()
        if ('error' in res) throw new Error('line version')
        // the day is compared on its own: a new day with the same rows must still move the page
        if (res.data.day !== known.current.day || res.data.version !== known.current.version) {
          known.current = res.data
          owed.current = true
        }
        await flush()
      },
    })
  }, [on, flush])

  return on && stale
}

type Props = {
  view: ApplicantsView
  today: string
  /** The day of the rows: `today` except on Another date. */
  date: string
  rows: DayRow[]
  counts: DayCounts | null
  /** The read of the day failed: never shown as an empty line. */
  failed: boolean
  version: string | null
  canEdit: boolean
}

export default function ApplicantsDesk({ view, today, date, rows: serverRows, counts, failed, version, canEdit }: Props) {
  const router = useRouter()
  const { run, busy } = useApplicantWrite()
  const [fileId, setFileId] = useState<string | null>(null)
  const [dialog, setDialog] = useState<'add' | 'settings' | null>(null)
  const [myTable, setMyTable] = useState<number | null>(null)
  const [needTable, setNeedTable] = useState(false)
  const tableRef = useRef<HTMLSelectElement>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  const stale = useLineFreshness(view === 'today', today, version, fileId !== null || dialog !== null)

  useEffect(() => {
    const saved = Number(readStorage(MY_TABLE_KEY))
    if (Number.isInteger(saved) && saved >= 1 && saved <= 20) setMyTable(saved)
  }, [])

  // A call's answer is painted on its row until the refreshed rows carry a rev at least as new.
  const [painted, setPainted] = useState<Record<string, { rev: number; table: number }>>({})
  const rows = serverRows.map((r) => {
    const p = painted[r.visitId]
    return p && p.rev > r.rev ? { ...r, line: 'called' as const, table: p.table, rev: p.rev } : r
  })

  const remember = () => {
    openerRef.current = document.activeElement as HTMLElement | null
  }
  const returnFocus = useCallback((event: Event) => {
    event.preventDefault()
    focusFirstAvailable([openerRef.current])
  }, [])
  const openFile = (applicantId: string) => {
    remember()
    setFileId(applicantId)
  }
  const openDialog = (which: 'add' | 'settings') => {
    remember()
    setDialog(which)
  }

  async function call(row?: DayRow) {
    if (!myTable) {
      setNeedTable(true)
      tableRef.current?.focus()
      return
    }
    const answer = await run({ verb: 'Call', done: 'called' }, () =>
      row ? callApplicant(row.visitId, row.rev, myTable) : callNextApplicant(myTable),
    )
    if (!answer) return
    if (!answer.ok) {
      toast.error(answer.text)
      return
    }
    const { visitId, number, rev } = answer.data
    setPainted((current) => ({ ...current, [visitId]: { rev, table: myTable } }))
    toast.success(`Calling number ${formatLineNumber(number)} to Table ${myTable}.`)
  }

  const list: DayListOptions = {
    myTable,
    canCall: canEdit && view === 'today',
    busy,
    past: view === 'date' && date < today,
    onCall: (row) => void call(row),
    onOpen: openFile,
  }

  return (
    <div className="space-y-4 p-4 md:p-6">
      <PageHeading
        title="Applicants"
        caption={<PhtDate ymd={today} />}
        action={
          canEdit && view === 'today' ? (
            <Button type="button" className={TAP_MD} disabled={busy} onClick={() => void call()}>
              Call next
            </Button>
          ) : undefined
        }
        secondary={
          canEdit ? (
            <>
              <Button type="button" variant="outline" className={TAP_MD} onClick={() => openDialog('add')}>
                Add applicant
              </Button>
              <Button type="button" variant="outline" className={TAP_MD} onClick={() => openDialog('settings')}>
                Line settings
              </Button>
            </>
          ) : undefined
        }
      />
      <LinkTabs
        label="Applicant lists"
        current={view}
        items={[
          { id: 'today', label: 'Today', href: APPLICANTS_PATH },
          { id: 'date', label: 'Another date', href: `${APPLICANTS_PATH}?view=date` },
          { id: 'open', label: 'All open', href: `${APPLICANTS_PATH}?view=open` },
        ]}
      />

      {view === 'today' && canEdit && (
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="my-table" className="text-sm font-medium">
            My table
          </label>
          <select
            id="my-table"
            ref={tableRef}
            value={myTable ?? ''}
            onChange={(e) => {
              const next = Number(e.target.value) || null
              setMyTable(next)
              setNeedTable(false)
              writeStorage(MY_TABLE_KEY, next ? String(next) : '')
            }}
            className={cn('rounded-md border bg-background px-3 text-base md:text-sm', TAP_SELECT_MD)}
          >
            <option value="">Pick a table</option>
            {Array.from({ length: 20 }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                Table {n}
              </option>
            ))}
          </select>
          {needTable && (
            <p role="alert" className="text-sm text-danger-fg">
              Pick your table first, then call.
            </p>
          )}
        </div>
      )}

      {stale && (
        <p role="status" className="rounded-lg bg-warning-bg px-4 py-3 text-sm text-warning-fg">
          Connection lost. This list may be old.
        </p>
      )}

      {view === 'date' && (
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="line-date" className="text-sm font-medium">
            Date
          </label>
          <Input
            id="line-date"
            type="date"
            max={today}
            value={date}
            onChange={(e) => e.target.value && router.push(`${APPLICANTS_PATH}?view=date&date=${e.target.value}`, { scroll: false })}
            className={cn('w-auto', TAP_MD)}
          />
        </div>
      )}

      {view !== 'open' && failed && <LoadFailedAlert what={view === 'today' ? "today's line" : 'that day'} />}
      {view === 'date' && !failed && <Counts date={date} counts={counts} />}

      {view !== 'open' && !failed && (
        <Shell<DayRow>
          key={view}
          parts={{
            title: view === 'today' ? "Today's line" : 'People who came that day',
            subtitle: `${rows.length} signed up`,
            statusTaxonomy: STAGE_SECTIONS,
            columns: dayColumns(list),
            mobileFields: dayMobileFields(list),
            filterConfig: {},
            storageKey: 'applicants-day',
            preSectionsSlot:
              rows.length === 0 ? (
                <EmptyState kind="nothing-yet" message={view === 'today' ? 'No one has signed up today.' : 'No one signed up that day.'} />
              ) : undefined,
          }}
          sections={stageSections(rows, (r) => (view === 'date' ? (r.stageAtClose ?? r.stage) : r.stage))}
          getRowId={(r) => r.visitId}
        />
      )}

      {view === 'open' && <OpenList refreshedAt={serverRows} onOpen={openFile} />}

      {fileId && (
        <ApplicantFile
          key={fileId}
          applicantId={fileId}
          today={today}
          canEdit={canEdit}
          run={run}
          busy={busy}
          onClose={() => setFileId(null)}
          onOpenOther={setFileId}
          returnFocus={returnFocus}
        />
      )}
      {dialog === 'add' && <AddApplicantDialog run={run} busy={busy} onClose={() => setDialog(null)} returnFocus={returnFocus} />}
      {dialog === 'settings' && <LineSettingsDialog run={run} busy={busy} onClose={() => setDialog(null)} returnFocus={returnFocus} />}
    </div>
  )
}

/** The queue shell without its URL-driven parts. */
function Shell<TRow>(props: {
  parts: ShellParts<TRow>
  sections: SectionPayload<TRow>[]
  getRowId: (row: TRow) => string
  searchValue?: string
  activePillId?: string | null
  onSearch?: (q: string) => void
  onPill?: (id: string | null) => void
  onPage?: (page: number) => void
  onClearFilters?: () => void
}) {
  return (
    <QueuePageShell<TRow>
      config={{ ...shellConfig(props.parts), perPageOptions: [OPEN_PAGE_SIZE] }}
      sections={props.sections}
      getRowId={props.getRowId}
      getRowKind={props.getRowId}
      searchValue={props.searchValue ?? ''}
      activePillId={props.activePillId ?? null}
      detachmentId={null}
      onSearchCommit={(q) => props.onSearch?.(q)}
      onPillCommit={(id) => props.onPill?.(id)}
      onDetachmentCommit={() => {}}
      onPerPageCommit={() => {}}
      onPageNavigate={(href) => props.onPage?.(Number(href))}
      onClearFilters={props.onClearFilters}
    />
  )
}

/** The end-of-day counts of a past day. */
function Counts({ date, counts }: { date: string; counts: DayCounts | null }) {
  if (!counts) return <p className="text-sm text-muted-foreground">No end-of-day count</p>
  const total = (by: Record<StageKey, number>) => STAGE_KEYS.reduce((sum, s) => sum + by[s], 0)
  return (
    <Panel title="End-of-day count">
      <p className="mb-2 text-sm text-muted-foreground">
        As of 11:55 PM
        {phtDateOf(counts.countedAt) !== date && (
          <>
            {' '}
            (counted <PhtDateTime value={counts.countedAt} preset="medium" />)
          </>
        )}
      </p>
      <table className="w-full max-w-md text-sm">
        <thead>
          <tr className="text-left text-muted-foreground">
            <th className="py-1 font-medium">Status</th>
            <th className="py-1 text-right font-medium">Came that day</th>
            <th className="py-1 text-right font-medium">On file</th>
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {STAGE_KEYS.map((s) => (
            <tr key={s} className="border-t">
              <td className="py-1">{STAGE_LABELS[s]}</td>
              <td className="py-1 text-right">{counts.seen[s]}</td>
              <td className="py-1 text-right">{counts.open[s]}</td>
            </tr>
          ))}
          <tr className="border-t font-semibold">
            <td className="py-1">Total</td>
            <td className="py-1 text-right">{total(counts.seen)}</td>
            <td className="py-1 text-right">{total(counts.open)}</td>
          </tr>
        </tbody>
      </table>
    </Panel>
  )
}

/**
 * Everyone still open, and the search. The typed text stays in this state and travels by action, never in the address.
 * `refreshedAt` changes with every page refresh, so a write's refresh searches again.
 */
function OpenList({ refreshedAt, onOpen }: { refreshedAt: unknown; onOpen: (id: string) => void }) {
  const [query, setQuery] = useState({ q: '', stage: null as StageKey | null, notSeen30: false, page: 1 })
  const [result, setResult] = useState<{ rows: OpenRow[]; total: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const asked = useRef(0)

  useEffect(() => {
    const mine = ++asked.current
    const { q, stage, notSeen30, page } = query
    searchApplicants({ q, stages: stage ? [stage] : [], notSeen30, page })
      .then((res) => {
        if (mine !== asked.current) return
        setError('error' in res ? res.error : null)
        setResult('error' in res ? null : res.data)
      })
      .catch((e) => {
        if (mine !== asked.current) return
        setError(actionFailureText(e, loadFailedText('the applicants')))
        setResult(null)
      })
  }, [query, attempt, refreshedAt])

  const change = (patch: Partial<typeof query>) => setQuery((current) => ({ ...current, page: 1, ...patch }))
  const total = result?.total ?? 0
  const filtered = !!(query.q || query.stage || query.notSeen30)

  return (
    <div className="space-y-3">
      {error && <LoadFailedAlert what="the applicants" error={error} onRetry={() => setAttempt((n) => n + 1)} />}
      {!error && !result && <p className="text-sm text-muted-foreground">Loading…</p>}
      <Shell<OpenRow>
        parts={{
          title: 'All open applicants',
          subtitle: query.stage ? STAGE_LABELS[query.stage] : 'New Today, Requirement Completion, Returned and Passed',
          statusTaxonomy: [OPEN_SECTION],
          columns: openColumns(onOpen),
          mobileFields: openMobileFields(onOpen),
          storageKey: 'applicants-open',
          filterConfig: {
            typePills: STAGE_KEYS.map((s) => ({ id: s, label: STAGE_LABELS[s] })),
            search: { placeholder: 'Name, or 4 or more digits of the cell number', label: 'Search', defaultValue: query.q },
            extraSlots: (
              <label className={cn('inline-flex items-center gap-2 text-sm', TAP_MD)}>
                {/* tap-ok: the wrapping <label> carries TAP_MD, so the whole row is the target */}
                <input type="checkbox" className="size-4" checked={query.notSeen30} onChange={(e) => change({ notSeen30: e.target.checked })} />
                No visit for 30 days
              </label>
            ),
          },
        }}
        sections={
          result
            ? [
                {
                  taxonomy: OPEN_SECTION,
                  rows: result.rows,
                  totalRows: total,
                  page: query.page,
                  perPage: OPEN_PAGE_SIZE,
                  prevHref: query.page > 1 ? String(query.page - 1) : null,
                  nextHref: query.page * OPEN_PAGE_SIZE < total ? String(query.page + 1) : null,
                },
              ]
            : []
        }
        getRowId={(r) => r.id}
        searchValue={query.q}
        activePillId={query.stage}
        onSearch={(q) => q !== query.q && change({ q })}
        onPill={(id) => change({ stage: id as StageKey | null })}
        onPage={(page) => setQuery((current) => ({ ...current, page }))}
        onClearFilters={filtered ? () => change({ q: '', stage: null, notSeen30: false }) : undefined}
      />
    </div>
  )
}
