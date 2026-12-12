// Overview tab body: lane status chips, banners, the AI budget card, today's figures and what needs attention.
// Presentation only, server-safe; the only interactive piece is SendLists (the row actions).
import Link from 'next/link'
import { KpiTile } from '@/components/uir-stats/KpiTile'
import { MCDO_ADMIN_PATHS } from '@/lib/mcdo-form/routes'
import McdoAiBudgetCard from '@/components/reports/McdoAiBudgetCard'
import { fmtInt } from '@/lib/uir-stats/format'
import { cn } from '@/lib/utils'
import HeldSummaryCard from './HeldSummaryCard'
import SendLists from './SendLists'
import type { OverviewData } from './types'

const SEVERITY: Record<string, string> = {
  info: 'border-blue-200 bg-blue-50 text-blue-900',
  warn: 'border-amber-200 bg-amber-50 text-amber-900',
  error: 'border-red-200 bg-red-50 text-red-900',
}

const CHIP = 'inline-flex items-center rounded-full border px-3 py-1 text-xs font-medium'
const CHIP_ON = 'border-emerald-300 bg-emerald-50 text-emerald-800'
const CHIP_OFF = 'border-gray-300 bg-gray-50 text-gray-700'
const CHIP_WARN = 'border-amber-300 bg-amber-50 text-amber-900'

const n = (v: number) => fmtInt(v)

export default function OverviewBody({ data, franchise = 0 }: { data: OverviewData; franchise?: number }) {
  const { progress: p } = data
  const backlogChip = !data.backlogEnabled ? { text: 'Backlog off', cls: CHIP_OFF } : data.backlogPaused ? { text: 'Backlog paused', cls: CHIP_WARN } : { text: 'Backlog ON', cls: CHIP_ON }
  const sentToday = p.pace.sentToday + p.newLane.sentTodayAll
  const warn = (v: number) => (v > 0 ? 'warn' as const : 'default' as const)
  return (
    <>
      <ul className="flex flex-wrap gap-2" aria-label="Sending status">
        <li className={cn(CHIP, data.newEnabled ? CHIP_ON : CHIP_OFF)}>{data.newEnabled ? 'New reports ON' : 'New reports off'}</li>
        <li className={cn(CHIP, backlogChip.cls)}>{backlogChip.text}</li>
        {!data.canEdit && <li className={cn(CHIP, CHIP_OFF)}>Read-only access</li>}
      </ul>

      {p.banners.map((b) => <p key={b.id} role={b.severity === 'error' ? 'alert' : 'status'} className={cn('rounded-md border px-4 py-2 text-sm', SEVERITY[b.severity] ?? SEVERITY.info)}>{b.text}</p>)}

      <McdoAiBudgetCard spend={p.ai.spend} />

      <section aria-labelledby="mcdo-today-h" className="grid gap-2">
        <h2 id="mcdo-today-h" className="text-base font-semibold text-gray-900">Today</h2>
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6" data-testid="mcdo-today">
          <KpiTile label="Sent today" value={n(sentToday)} sub={`${n(p.pace.sentToday)} backlog + ${n(p.newLane.sentTodayAll)} new`} />
          <KpiTile label="Queued" value={n(p.backlog.queued)} sub="waiting to be sent" />
          <KpiTile label="Waiting for AI" value={n(p.backlog.awaitingAi)} tone={warn(p.backlog.awaitingAi)} sub="AI tidy-up pending" />
          <KpiTile label="Failed" value={n(p.backlog.failed)} tone={warn(p.backlog.failed)} sub="the form refused" />
          <KpiTile label="Uncertain" value={n(p.backlog.uncertain)} tone={warn(p.backlog.uncertain)} sub="unclear answer" />
          <KpiTile label="Held" value={n(p.backlog.held)} tone={warn(p.backlog.held)} sub="needs someone to fix" />
        </div>
      </section>

      {franchise > 0 && (
        <p className="text-sm text-gray-700">
          <Link className="font-medium text-blue-700 underline" href={MCDO_ADMIN_PATHS.franchise}>{n(franchise)} Franchise (not sent)</Link>
          <span className="text-gray-500"> — reports from franchise stores are kept as a record and never sent to McDo.</span>
        </p>
      )}

      <SendLists data={data} />
      <HeldSummaryCard heldByReason={p.heldByReason} />
    </>
  )
}
