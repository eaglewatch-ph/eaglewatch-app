import Link from 'next/link'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import MobileCard from '@/components/cards/MobileCard'
import { ChartCard } from '@/components/stats/ChartCard'
import { TAP_MD, TAP_ROW_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { formatTimestampDatePHT } from '@/lib/datetime/pht'
import { STAGE_LABEL } from '@/lib/ci-stats/format'
import type { CiStatsResult } from '@/lib/ci-stats/types'
import { StagePill } from './StagePill'
const BASE = '/dashboard/reports/securityassistant/critical-incident'
export function CctvOutstanding({ rows, onViewAll, showTable, onToggleTable }: { rows: CiStatsResult['cctv']['outstanding']; onViewAll?: (id: string) => void; showTable: boolean; onToggleTable: (id: string) => void }) {
  const table = { columns: ['Ref', 'Site', 'Stage', 'Requested on', 'Days since', 'Form on file'], rows: rows.map((r) => [r.ref, r.site, STAGE_LABEL[r.stage], r.requested_at ? formatTimestampDatePHT(r.requested_at) : 'date unknown', r.days_since, r.form ? 'yes' : 'no']) }
  return (
    <ChartCard id="cctv_out" title="Outstanding hand-overs" tag="internal" hint={<span>requested, not yet given to police</span>} table={table} showTable={showTable} onToggleTable={onToggleTable} onViewAll={onViewAll} state={rows.length ? 'ready' : 'empty'} emptyText="Every requested recording has been given to police."
      summary={`${rows.length} CCTV requests are outstanding.`}>
      {/* desktop */}
      <div className="-mx-1 hidden overflow-x-auto md:block">
        <Table>
          <TableHeader><TableRow><TableHead>Ref</TableHead><TableHead>Site</TableHead><TableHead>Stage</TableHead><TableHead>Requested</TableHead><TableHead className="text-right">Days</TableHead><TableHead>Form</TableHead></TableRow></TableHeader>
          <TableBody>{rows.map((r) => (
            <TableRow key={r.id} className={TAP_ROW_MD}>
              <TableCell><Link href={`${BASE}/${r.id}`} className={cn(TAP_MD, 'inline-flex items-center font-mono text-xs text-blue-700 hover:underline')}>{r.ref ?? '—'}</Link></TableCell>
              <TableCell className="max-w-[200px] truncate">{r.site ?? '—'}</TableCell><TableCell><StagePill stage={r.stage} short /></TableCell>
              <TableCell className="whitespace-nowrap text-xs">{r.requested_at ? formatTimestampDatePHT(r.requested_at) : <i className="text-gray-500">date unknown</i>}</TableCell>
              <TableCell className={cn('text-right tabular-nums', (r.days_since ?? 99) > 7 && 'font-semibold text-amber-800')}>{r.days_since ?? '—'}</TableCell>
              <TableCell>{r.form ? 'yes' : <span className="text-amber-800">no</span>}</TableCell>
            </TableRow>))}</TableBody>
        </Table>
      </div>
      {/* phones */}
      <div className="grid gap-2 md:hidden">
        {rows.map((r) => (
          <MobileCard key={r.id} rowId={r.id}
            primary={<span className="font-mono text-xs text-gray-500">{r.ref ?? '—'}</span>}
            secondary={<span><StagePill stage={r.stage} short /> {r.site ?? '—'}</span>}
            body={<span className={cn('text-xs', (r.days_since ?? 99) > 7 && 'font-semibold text-amber-800')}>{r.requested_at ? formatTimestampDatePHT(r.requested_at) : 'date unknown'} · {r.days_since ?? '—'} days since · form {r.form ? 'yes' : 'no'}</span>}
            actions={<Link href={`${BASE}/${r.id}`} className={cn(TAP_MD, 'inline-flex items-center text-xs font-medium text-blue-700')}>Open</Link>} />
        ))}
      </div>
    </ChartCard>
  )
}
