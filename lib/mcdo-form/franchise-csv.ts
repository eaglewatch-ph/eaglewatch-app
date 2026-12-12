// The franchise list as a CSV for the franchise owner. `toCsv` neutralizes spreadsheet formulas in every cell.
import { toCsv, type CsvColumn } from '@/lib/csv'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import type { FranchiseExportRow } from './franchise-load'

const COLUMNS: CsvColumn<FranchiseExportRow>[] = [
  { header: 'UIR no.', accessor: (r) => r.uirRef },
  { header: 'Incident date', accessor: (r) => formatPhtDateTime(r.incidentDate, 'medium') },
  { header: 'Post', accessor: (r) => r.postName },
  { header: 'Incident type', accessor: (r) => r.incidentType },
  { header: 'Risk', accessor: (r) => r.risk },
  { header: 'Guard', accessor: (r) => r.guard },
  { header: 'Who', accessor: (r) => r.who },
  { header: 'What', accessor: (r) => r.what },
  { header: 'When', accessor: (r) => r.when },
  { header: 'Where', accessor: (r) => r.where },
  { header: 'Why', accessor: (r) => r.why },
  { header: 'How', accessor: (r) => r.how },
  { header: 'Actions taken', accessor: (r) => r.actionsTaken },
]

export const buildFranchiseCsv = (rows: FranchiseExportRow[]): string => toCsv(COLUMNS, rows)
