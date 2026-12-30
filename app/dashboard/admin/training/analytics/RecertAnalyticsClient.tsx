'use client'
import { useCallback, useEffect, useMemo, useState, useTransition, type ReactNode } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { Loader2, X } from 'lucide-react'
import { RECERT_SLA_TARGET } from '@/lib/training/recert'
import SLAMetricStrip from '@/components/admin/queue-page/SLAMetricStrip'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { PageHeading } from '@/components/ui/page-heading'
import { Panel } from '@/components/ui/panel'
import { StatusChip } from '@/components/ui/status-chip'
import { useUrlParams } from '@/lib/use-url-params'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { TrainingAudience } from '@/lib/training/dashboard-state'
import type { RecertAnalytics, CohortDimension, CohortStat } from '@/lib/training/recert-analytics'
import {
  cohortDimensionsFor,
  cohortRowsFor,
  cohortHref,
  buildAnalyticsMetrics,
  ANALYTICS_CSV_COLUMNS,
} from './recert-analytics-config'
import {
  WorkforceCompositionBar,
  OverdueAgingBar,
  CadenceSourceCallout,
  RateBulletCell,
  ComplianceTrendCard,
  ThroughputCard,
} from './recert-analytics-ui'
import { exportRecertAnalyticsRows } from './recert-analytics-export-actions'
import type { KpiDeltas, TrendPoint, ThroughputBarRow, SnapshotScope } from '@/lib/training/recert-trend'
import { cn } from '@/lib/utils'
import { useToday } from '@/lib/datetime/today-context'
import { TAP_MD } from '@/lib/ui/tap-target'

const PAGE_SIZE = 25

type Props = {
  audience: TrainingAudience
  analytics: RecertAnalytics
  clientOptions: { id: string; name: string }[]
  curriculaOptions: { id: string; name: string }[]
  clientId: string | null
  curriculumId: string | null
  curriculumLabel: string | null
  initialCohort: CohortDimension
  kpiDeltas: KpiDeltas | null
  /** `null` = that read did not load. */
  trendPoints: TrendPoint[] | null
  throughputRows: ThroughputBarRow[] | null
  /** The "due soon" window set in the training settings. */
  dueSoonDays: number
  /** Server-built content under the page heading (the office page's explanation). */
  introSlot?: ReactNode
  lineScope: { scope: SnapshotScope; scopeId: string | null }
  lineScopeLabel: string
  launchNote: string
}

export default function RecertAnalyticsClient(props: Props) {
  const today = useToday() // server-computed PHT day for the export filename
  const { writeParams } = useUrlParams()
  const sp = useSearchParams()
  const [pending, startTransition] = useTransition()
  /** The address the pager's last page turn produced. Only that turn may move the window; Back/Forward forgets it. */
  const [turned, setTurned] = useState<string | null>(null)
  useEffect(() => {
    const forget = () => setTurned(null)
    window.addEventListener('popstate', forget)
    return () => window.removeEventListener('popstate', forget)
  }, [])

  // ── URL-backed view state ────────────────────────────────────────────────
  // useSearchParams is the single source of truth for the two client-applied
  // controls (cohort + page), matching the Onboarding / Refreshers lenses:
  // Next keeps the hook in sync with native History writes, so a chip click
  // re-renders in the same frame with no navigation, AND the browser Back
  // button walks the cohort/page history. The previous useState pair looked
  // identical on screen but Back did nothing and a deep link only worked on a
  // cold load.
  const dimensions = cohortDimensionsFor(props.audience)
  const cohort: CohortDimension =
    dimensions.find((d) => d.id === sp.get('cohort'))?.id ?? props.initialCohort
  const page = Math.max(1, parseInt(sp.get('page') ?? '', 10) || 1)

  const metrics = useMemo(() => buildAnalyticsMetrics(props.analytics, props.kpiDeltas, props.audience, props.dueSoonDays), [props.analytics, props.kpiDeltas, props.audience, props.dueSoonDays])
  const rows = cohortRowsFor(props.analytics, cohort)
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE))
  const clamped = Math.min(Math.max(1, page), totalPages)
  const pageRows = rows.slice((clamped - 1) * PAGE_SIZE, clamped * PAGE_SIZE)
  const col = dimensions.find((d) => d.id === cohort)

  const { module: mSrc, client: cSrc, detachment: dSrc } = props.analytics.cadenceSourceSplit
  const overrideOverdue = cSrc + dSrc
  const totalOverdueRows = mSrc + cSrc + dSrc

  // Cohort and page are the client's alone: written shallow (pushed, so Back walks them).
  function pickCohort(c: CohortDimension) {
    // A page cursor from the previous cohort is meaningless in the new one.
    writeParams((p) => { p.set('cohort', c); p.delete('page') }, { push: true, shallow: true })
  }
  function gotoPage(n: number) {
    writeParams((p) => {
      if (n > 1) p.set('page', String(n)); else p.delete('page')
      setTurned(p.toString())
    }, { push: true, shallow: true })
  }

  // Data-scope filters DO refetch (they change the loaded dataset), so these navigate; only the page cursor is dropped, because the row set
  // underneath it is about to change.
  const pushScope = useCallback((mutate: (p: URLSearchParams) => void) => {
    startTransition(() => writeParams((p) => { mutate(p); p.delete('page') }, { push: true }))
  }, [writeParams])

  function setClient(id: string | null) {
    pushScope((p) => { if (id) p.set('client', id); else p.delete('client') })
  }
  function clearCurriculum() {
    pushScope((p) => p.delete('curriculum'))
  }

  // Trend line scope is a data-scope (refetches a different snapshot series).
  function setLineScope(value: string) {
    pushScope((p) => {
      if (value === 'global') {
        p.set('scope', 'global')
        p.delete('scopeId')
      } else {
        const [scope, scopeId] = value.split(':')
        p.set('scope', scope)
        p.set('scopeId', scopeId)
      }
    })
  }
  const lineScopeValue = props.lineScope.scope === 'global' ? 'global' : `${props.lineScope.scope}:${props.lineScope.scopeId}`

  const people = props.audience === 'office' ? 'Office staff' : 'Guards'
  const filters = { clientId: props.clientId, curriculumId: props.curriculumId }
  const count = (n: number) => <span className="tabular-nums">{n}</span>
  const columns: RTColumn<CohortStat>[] = [
    {
      id: 'cohort', label: col?.colHeader, card: 'name',
      render: (r) => <Link href={cohortHref(cohort, r.key, props.audience, filters)} className={cn(TAP_MD, 'inline-flex items-center break-words font-medium text-link hover:underline md:inline')}>{r.label}</Link>,
    },
    { id: 'people', label: people, cardLabel: '', align: 'right', render: (r) => count(r.totalGuards) },
    { id: 'compliant', label: 'Compliant', align: 'right', render: (r) => count(r.compliant) },
    {
      id: 'due_soon', label: 'Due soon', card: 'chip', align: 'right', render: (r) => count(r.dueSoon),
      cardRender: (r) => (r.dueSoon > 0 ? <StatusChip tone="warning" icon="attention">Due soon {r.dueSoon}</StatusChip> : null),
    },
    {
      id: 'overdue', label: 'Overdue', card: 'chip', align: 'right', render: (r) => count(r.overdue),
      cardRender: (r) => (r.overdue > 0 ? <StatusChip tone="danger">Overdue {r.overdue}</StatusChip> : null),
    },
    {
      id: 'rate', card: 'fact', align: 'right',
      label: <>Compliance rate <span className="font-normal">(mark = {RECERT_SLA_TARGET}% target)</span></>,
      render: (r) => <RateBulletCell rate={r.rate} />,
      cardRender: (r) => `${r.rate.toFixed(1)}% compliant · ${r.totalGuards} ${people.toLowerCase()}`,
    },
  ]

  return (
    <div className="space-y-4">
      <PageHeading
        title="Training analytics"
        caption="Who is up to date on repeating training, as of now"
        secondary={(
          <ListExportMenu<Record<string, unknown>>
            label="Onboarding & Training — Analytics"
            triggerLabel="Export"
            csv={{
              filename: `recert-analytics-${cohort}-${today}.csv`,
              columns: props.audience === 'office'
                ? ANALYTICS_CSV_COLUMNS.map((c) => c.field === 'guards' ? { ...c, label: 'Office staff' } : c)
                : ANALYTICS_CSV_COLUMNS,
              fetchRows: () =>
                exportRecertAnalyticsRows({ clientId: props.clientId, curriculumId: props.curriculumId, audience: props.audience, cohort }),
            }}
          />
        )}
      />
      {props.introSlot}
      {(props.audience === 'guards' || props.curriculumId) && (
        <div className="flex flex-wrap items-center gap-2">
          {props.audience === 'guards' && (
            <Select value={props.clientId ?? '__all__'} onValueChange={(v) => setClient(v === '__all__' ? null : v)}>
              <SelectTrigger aria-label="Client" className={cn(TAP_MD, 'w-full text-sm sm:w-[220px] md:h-9')}>
                <SelectValue placeholder="All clients" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__">All clients</SelectItem>
                {props.clientOptions.map((c) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
              </SelectContent>
            </Select>
          )}
          {props.curriculumId && (
            <Button type="button" variant="outline" className={cn(TAP_MD, 'h-auto whitespace-normal')} onClick={clearCurriculum}>
              Curriculum: {props.curriculumLabel ?? 'Selected'} <X aria-hidden="true" />
              <span className="sr-only">Clear curriculum filter</span>
            </Button>
          )}
        </div>
      )}
      {/* The overlay keys off the data-scope transition (client / curriculum / trend scope), the only writes that refetch. */}
      <div className="relative space-y-4" aria-busy={pending || undefined}>
        {pending && (
          <div className="absolute inset-0 z-20 flex items-start justify-center rounded-lg bg-background/60 pt-32">
            <span className="inline-flex items-center gap-2 rounded-full border bg-card px-4 py-2 text-sm font-medium shadow-sm" role="status">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              Loading…
            </span>
          </div>
        )}
        {/* Five tiles: one row from `lg`, set from here so the shared strip stays as other pages have it. */}
        <div className="lg:[&>div]:grid-cols-5"><SLAMetricStrip metrics={metrics} /></div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <WorkforceCompositionBar audience={props.audience} kpis={props.analytics.kpis} />
          <OverdueAgingBar audience={props.audience} aging={props.analytics.aging} overdue={props.analytics.kpis.overdue} filters={filters} />
        </div>

        <CadenceSourceCallout overrideOverdue={overrideOverdue} totalOverdueRows={totalOverdueRows} />

        {/* Compliance history is scoped to the selected audience. */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <ComplianceTrendCard
            points={props.trendPoints}
            launchNote={props.launchNote}
            scopeControl={
              <Select value={lineScopeValue} onValueChange={setLineScope}>
                <SelectTrigger aria-label="History of" className={cn(TAP_MD, 'w-full text-sm md:h-9 md:w-[200px]')}>
                  <SelectValue placeholder="Everyone" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="global">Everyone</SelectItem>
                  {props.audience === 'office' && props.analytics.byPosition.map((p) => (
                    <SelectItem key={`position:${p.key}`} value={`position:${p.key}`}>{p.label}</SelectItem>
                  ))}
                  {props.clientOptions.map((c) => <SelectItem key={`client:${c.id}`} value={`client:${c.id}`}>{c.name}</SelectItem>)}
                  {props.curriculaOptions.map((c) => <SelectItem key={`curriculum:${c.id}`} value={`curriculum:${c.id}`}>{c.name}</SelectItem>)}
                </SelectContent>
              </Select>
            }
          />
          <ThroughputCard rows={props.throughputRows} />
        </div>

        <Panel>
          <div className="mb-3 flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center md:justify-between">
            {/* The look of components/ui/tabs; the roles and ids are this page's own (one panel, five tabs). */}
            <div className="inline-flex flex-wrap rounded-lg bg-muted p-[3px]" role="tablist" aria-label="Cohort dimension">
              {dimensions.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  id={`analytics-tab-${d.id}`}
                  role="tab"
                  aria-selected={cohort === d.id}
                  aria-controls="analytics-cohort-panel"
                  onClick={() => pickCohort(d.id)}
                  className={cn(
                    TAP_MD,
                    'rounded-md px-2 py-1 text-sm font-medium',
                    cohort === d.id ? 'bg-background text-foreground shadow-sm' : 'text-foreground/60 hover:text-foreground',
                  )}
                >
                  {d.label}
                </button>
              ))}
            </div>
            <span className="text-xs text-muted-foreground">Lowest rate first. Pick a name to open it.</span>
          </div>

          <div role="tabpanel" id="analytics-cohort-panel" aria-labelledby={`analytics-tab-${cohort}`}>
            <ResponsiveTable
              // Another cohort is another list: it starts at its own top.
              key={cohort}
              columns={columns}
              rows={pageRows}
              rowKey={(r) => r.key}
              cardVariant="list"
              rowPadClass="py-3"
              page={clamped}
              holdScreen={turned !== sp.toString()}
              emptyState={<EmptyState kind="nothing-yet" message="No repeating certifications in this view." />}
            />
          </div>

          {rows.length > PAGE_SIZE && (
            <div className="mt-3 overflow-hidden rounded-lg border">
              {/* Paging is in memory: the "hrefs" are just the page numbers handed back to onNavigate. */}
              <PaginationFooter
                page={clamped} perPage={PAGE_SIZE} total={rows.length}
                prevHref={clamped > 1 ? String(clamped - 1) : null}
                nextHref={clamped < totalPages ? String(clamped + 1) : null}
                onNavigate={(n) => gotoPage(Number(n))}
                perPageOptions={[PAGE_SIZE]} onPerPageChange={() => {}}
              />
            </div>
          )}
        </Panel>
      </div>
    </div>
  )
}
