'use client'
// The McDo UIR Stats page body (spec section 6.5). Pure presentation of the server-projected McdoProgressView: no fetching,
// no clock reads (invariant 5) - server time arrives as `view.generatedAt` / `view.todayPht`.
import Link from 'next/link'
import { useMemo, useState } from 'react'
import { Card, CardContent } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { ChartCard, type ChartTable } from '@/components/stats/ChartCard'
import { KpiTile } from '@/components/uir-stats/KpiTile'
import TablePagination, { usePagination } from '@/components/tables/TablePagination'
import McdoAiBudgetCard from '@/components/reports/McdoAiBudgetCard'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { bucketLabel } from '@/lib/uir-stats/series'
import { fmtInt } from '@/lib/uir-stats/format'
import { heldHref } from '@/lib/mcdo-form/routes'
import { cn } from '@/lib/utils'
import type { McdoBanner, McdoProgressView as View } from '@/lib/mcdo-form/progress'
import { McdoDailyChart, type McdoDailyRow } from './McdoDailyChart'

/** Rows per page of the client-paged tables (a pager shows only when there are more rows than this). */
const TABLE_PAGE = 10

const BLOCK_TEXT: Record<string, string> = {
  switch_off: 'backlog sending is switched off',
  paused: 'the backlog is paused',
  ai_paused: 'sending is paused while the AI is unavailable',
  send_paused: 'sending is stopped after problems with the form',
  no_capacity: 'the daily limits are set to zero',
}

const BANNER_STYLE: Record<McdoBanner['severity'], string> = {
  info: 'border-blue-200 bg-blue-50 text-blue-900',
  warn: 'border-amber-300 bg-amber-50 text-amber-900',
  error: 'border-rose-300 bg-rose-50 text-rose-900',
}

const n = (v: number) => fmtInt(v)

function Bar({ label, parts }: { label: string; parts: Array<{ pct: number; className: string }> }) {
  return (
    <div role="img" aria-label={label} className="flex h-full w-full overflow-hidden rounded-full bg-gray-100">
      {parts.map((p, i) => p.pct > 0 && <div key={i} className={p.className} style={{ width: `${p.pct}%` }} />)}
    </div>
  )
}

function Panel({ title, children, id }: { title: string; children: React.ReactNode; id?: string }) {
  return (
    <Card className="min-w-0" data-testid={id}>
      <CardContent className="grid gap-2 p-4">
        <h2 className="text-base font-semibold text-gray-900">{title}</h2>
        {children}
      </CardContent>
    </Card>
  )
}

function Num({ children }: { children: React.ReactNode }) {
  return <TableCell className="text-right tabular-nums">{children}</TableCell>
}

/** The incident-month table: client-paged (default 10) so a long history does not push the page down. */
function MonthTable({ rows }: { rows: View['byMonth'] }) {
  const pg = usePagination(rows, TABLE_PAGE)
  return (
    <>
      <Table>
        <TableHeader><TableRow><TableHead>Month</TableHead><TableHead className="text-right">Sent</TableHead><TableHead className="text-right">Remaining</TableHead></TableRow></TableHeader>
        <TableBody>
          {pg.slice.map((m) => (
            <TableRow key={m.month}><TableCell>{m.month}</TableCell><Num>{n(m.sent)}</Num><Num>{n(m.remaining)}</Num></TableRow>
          ))}
        </TableBody>
      </Table>
      {rows.length > TABLE_PAGE && <TablePagination {...pg} pageSizeOptions={null} />}
    </>
  )
}

/**
 * `heldPath` is the held list on the route the viewer is on (admin tab or SA page). `standalone` is the SA page, which has no tab
 * bar above it, so it carries its own page title; on the admin Progress tab the page shell supplies the title.
 */
export default function McdoProgressView({ view, heldPath, franchise = null, franchisePath, standalone = false }: {
  view: View
  heldPath: string
  /** Franchise reports the viewer can see (null = no line: the viewer has no franchise address). */
  franchise?: number | null
  franchisePath?: string
  standalone?: boolean
}) {
  const [showTable, setShowTable] = useState(false)
  const { backlog: b, pace, ai, newLane } = view

  const chartRows: McdoDailyRow[] = useMemo(
    () => view.daily.map((d) => ({ day: d.day, label: bucketLabel(d.day, 'day'), backlog: d.backlog, new: d.new, failed: d.failed })),
    [view.daily],
  )
  const chartTable: ChartTable = useMemo(
    () => ({ columns: ['Day', 'Backlog sent', 'New UIRs sent', 'Failed attempts'], rows: chartRows.map((r) => [r.label, r.backlog, r.new, r.failed]) }),
    [chartRows],
  )
  const failedDays = chartRows.filter((r) => r.failed > 0).length
  const totalSent30 = chartRows.reduce((a, r) => a + r.backlog + r.new, 0)

  const est = pace.estimate
  const estimateLine = est.finishDatePht
    ? <>Estimated finish: <PhtDate ymd={est.finishDatePht} />{est.daysLeft ? ` (about ${n(est.daysLeft)} more sending day${est.daysLeft === 1 ? '' : 's'})` : ' (today)'}</>
    : <>Estimated finish: not running &mdash; {BLOCK_TEXT[est.blockedBy ?? ''] ?? 'sending is not running'}</>

  const doneParts = [
    { pct: b.percentDone, className: 'bg-blue-600' },
  ]
  const heldParts = [{ pct: b.percentHeld, className: 'bg-amber-500' }]

  return (
    <div className="grid gap-4 py-4" data-testid="mcdo-progress">
      <div>
        {standalone && <h1 className="text-2xl font-bold text-gray-900">McDo UIR Stats</h1>}
        <p className="text-sm text-gray-600">How far the approved UIRs have got into McDo&rsquo;s form. Updated <PhtDateTime value={view.generatedAt} preset="medium" />.</p>
      </div>

      {view.banners.length > 0 && (
        <div className="grid gap-2" data-testid="mcdo-banners">
          {view.banners.map((x) => (
            <p key={x.id} data-banner={x.id} role={x.severity === 'error' ? 'alert' : 'status'} className={cn('rounded-md border px-3 py-2 text-sm', BANNER_STYLE[x.severity])}>{x.text}</p>
          ))}
        </div>
      )}

      <Card>
        <CardContent className="grid gap-3 p-4">
          <h2 className="text-base font-semibold text-gray-900" data-testid="mcdo-headline">{n(b.done)} of {n(b.total)} sent</h2>
          <div className="h-4"><Bar label={`${b.percentDone} percent of the backlog is done`} parts={doneParts} /></div>
          <p className="text-sm text-gray-700">
            {b.percentDone}% done: {n(b.sent)} sent by EagleWatch, {n(b.duplicate)} already filed by hand, {n(b.repeat)} folded into an open case. {n(b.total - b.done)} to go.
          </p>
          <div className="h-2"><Bar label={`${b.percentHeld} percent of the backlog is held`} parts={heldParts} /></div>
          <p className="text-sm text-gray-700">
            {n(b.held)} held ({b.percentHeld}%) &mdash; waiting for someone to fix something. {view.doneUpTo
              ? <>Backlog done up to <PhtDate ymd={view.doneUpTo} />; {n(b.held)} held, not counted.</>
              : <>Nothing is waiting to be sent; {n(b.held)} held, not counted.</>}
          </p>
          {b.notEligibleAfterApproval > 0 && <p className="text-xs text-gray-500">{n(b.notEligibleAfterApproval)} more were approved but no longer fit the McDo form; they are not part of the total.</p>}
          {franchise != null && franchise > 0 && franchisePath && (
            <p className="text-xs text-gray-500">{n(franchise)} from franchise stores are never sent and are not part of the total. <Link className="font-medium text-blue-700 underline" href={franchisePath}>See the franchise list</Link></p>
          )}
        </CardContent>
      </Card>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4" data-testid="mcdo-pace">
        <KpiTile label="Sent today" value={n(pace.sentToday)} sub={`of ${n(pace.dailyLimit)} allowed today (all stores)`} />
        <KpiTile label="Daily limit" value={n(pace.dailyLimit)} sub={`Backlog day ${n(pace.dayNumber)} · sends ${pace.windowStart}–${pace.windowEnd}`} />
        <KpiTile label="7-day average" value={pace.avg7.toLocaleString('en-PH', { maximumFractionDigits: 1 })} unit="a day" sub="backlog sent, your stores" />
        <KpiTile label="Failed or unsure" value={n(b.failed + b.uncertain)} tone={b.failed + b.uncertain > 0 ? 'warn' : 'default'} sub={`${n(b.failed)} failed · ${n(b.uncertain)} unsure`} />
      </div>
      <p className="text-sm font-medium text-gray-800" data-testid="mcdo-estimate">{estimateLine}</p>

      <ChartCard id="mcdo-daily" title="Sent per day" tag="internal" table={chartTable} showTable={showTable} onToggleTable={() => setShowTable((v) => !v)}
        state={chartRows.length ? 'ready' : 'empty'} emptyText="Nothing has been sent yet."
        hint={<span>Last 30 days{failedDays ? ` · ${failedDays} day${failedDays === 1 ? '' : 's'} with failed attempts (red dots)` : ''}</span>}
        summary={`${n(totalSent30)} UIRs sent in the last 30 days; ${failedDays} day${failedDays === 1 ? '' : 's'} had failed attempts.`}>
        <McdoDailyChart rows={chartRows} height={240} />
      </ChartCard>

      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title="By state" id="mcdo-by-state">
          <Table>
            <TableHeader><TableRow><TableHead>State</TableHead><TableHead className="text-right">UIRs</TableHead></TableRow></TableHeader>
            <TableBody>
              {([
                ['Sent', b.sent], ['Already filed by hand', b.duplicate], ['Folded into an open case', b.repeat],
                ['Queued', b.queued], ['Waiting for the AI', b.awaitingAi], ['Held', b.held], ['Unsure if it arrived', b.uncertain], ['Failed', b.failed],
              ] as Array<[string, number]>).map(([label, v]) => (
                <TableRow key={label}><TableCell>{label}</TableCell><Num>{n(v)}</Num></TableRow>
              ))}
            </TableBody>
          </Table>
        </Panel>

        <Panel title="Held, by reason" id="mcdo-held">
          {view.heldByReason.length === 0 ? <p className="text-sm text-gray-500">Nothing is held.</p> : (
            <Table>
              <TableHeader><TableRow><TableHead>Reason</TableHead><TableHead className="text-right">UIRs</TableHead></TableRow></TableHeader>
              <TableBody>
                {view.heldByReason.map((r) => (
                  <TableRow key={r.reason ?? 'other'}>
                    <TableCell>
                      {r.reason
                        ? <Link href={heldHref(heldPath, r.reason)} className="text-blue-700 hover:underline">{r.label}</Link>
                        : r.label}
                    </TableCell>
                    <Num>{n(r.count)}</Num>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </Panel>

        <Panel title="By incident month" id="mcdo-by-month">
          {view.byMonth.length === 0 ? <p className="text-sm text-gray-500">No backlog UIRs yet.</p> : <MonthTable rows={view.byMonth} />}
        </Panel>

        <Panel title="By McDo colour" id="mcdo-by-colour">
          {view.byColour.length === 0 ? <p className="text-sm text-gray-500">No backlog UIRs yet.</p> : (
            <Table>
              <TableHeader><TableRow><TableHead>Colour</TableHead><TableHead className="text-right">Total</TableHead><TableHead className="text-right">Sent</TableHead><TableHead className="text-right">Remaining</TableHead></TableRow></TableHeader>
              <TableBody>
                {view.byColour.map((c) => (
                  <TableRow key={c.colour}><TableCell>{c.colour}</TableCell><Num>{n(c.total)}</Num><Num>{n(c.sent)}</Num><Num>{n(c.remaining)}</Num></TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </Panel>

        <Panel title="Top 10 stores with the most still to send" id="mcdo-top-stores">
          {view.topStores.length === 0 ? <p className="text-sm text-gray-500">No store has anything left.</p> : (
            <Table>
              <TableHeader><TableRow><TableHead>Store</TableHead><TableHead className="text-right">Remaining</TableHead></TableRow></TableHeader>
              <TableBody>
                {view.topStores.map((s, i) => (
                  <TableRow key={`${s.name}-${i}`}><TableCell>{s.name}</TableCell><Num>{n(s.remaining)}</Num></TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </Panel>

        <Panel title="New UIRs" id="mcdo-new-lane">
          <p className="text-sm text-gray-700">{n(newLane.sentToday)} sent today (your stores) &middot; {n(newLane.sent7d)} in the last 7 days.</p>
          <p className="text-sm text-gray-700">
            {newLane.avgMinutesApproveToSent === null
              ? 'No new UIR has been sent in the last 7 days, so there is no average yet.'
              : `On average ${newLane.avgMinutesApproveToSent.toLocaleString('en-PH', { maximumFractionDigits: 1 })} minutes from approval to sent.`}
          </p>
        </Panel>

        <Panel title="AI tidy-up" id="mcdo-ai">
          <p className="text-sm text-gray-700">{n(ai.tidied)} tidied &middot; {n(ai.noFixes)} needed no fixes &middot; {n(ai.awaitingAi)} waiting for the AI &middot; {n(ai.aiFailed)} held because the AI failed.</p>
          {ai.paused && <p className="text-sm font-medium text-rose-800">Paused &mdash; AI unavailable.</p>}
          <McdoAiBudgetCard spend={ai.spend} variant="section" />
        </Panel>
      </div>
    </div>
  )
}
