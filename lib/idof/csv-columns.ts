// lib/idof/csv-columns.ts
import type { CsvColumn } from '@/lib/csv'
import type { IdofHistoryRow } from './history-row'

export const HISTORY_CSV_COLUMNS: CsvColumn<IdofHistoryRow>[] = [
  { header: 'Site', accessor: (r) => r.site },
  { header: 'Client', accessor: (r) => r.client ?? '' },
  { header: 'Type', accessor: (r) => r.requestType },
  { header: 'Post type', accessor: (r) => r.postType },
  { header: 'Guard heads', accessor: (r) => r.heads },
  { header: 'Hours/day', accessor: (r) => r.hoursPerDay ?? '' },
  { header: 'Start date', accessor: (r) => r.startDate },
  { header: 'End date', accessor: (r) => r.displayEndDate ?? (r.isHistorical ? 'Historical' : '') },
  { header: 'IDOF #', accessor: (r) => r.idofNumber ?? '' },
  { header: 'IDOF type', accessor: (r) => r.idofType ?? '' },
  { header: 'Reported by', accessor: (r) => r.reportedBy ?? '' },
  { header: 'Received by', accessor: (r) => r.receivedBy ?? '' },
  { header: 'Sent to Accounting', accessor: (r) => r.accountingInformedAt ?? '' },
  { header: 'Sent to Accounting by', accessor: (r) => r.accountingInformedBy ?? '' },
  { header: 'Accounting acknowledged', accessor: (r) => r.accountingConfirmedAt ?? '' },
  { header: 'Acknowledged by', accessor: (r) => r.accountingConfirmedByName ?? '' },
  { header: 'Source', accessor: (r) => r.source },
  { header: 'From augmentation report', accessor: (r) => r.fromAugmentationReport ? 'Yes' : '' },
  { header: 'Flag reason', accessor: (r) => r.flagReason ?? '' },
  { header: 'Remarks', accessor: (r) => r.remarks ?? '' },
]

export type YearlyCsvRow = {
  direction: 'Increase' | 'Decrease'
  site: string
  client: string | null
  heads: number
  date: string
}

export const YEARLY_CSV_COLUMNS: CsvColumn<YearlyCsvRow>[] = [
  { header: 'Direction', accessor: (r) => r.direction },
  { header: 'Site', accessor: (r) => r.site },
  { header: 'Client', accessor: (r) => r.client ?? '' },
  { header: 'Guard heads', accessor: (r) => r.heads },
  { header: 'Date', accessor: (r) => r.date },
]
