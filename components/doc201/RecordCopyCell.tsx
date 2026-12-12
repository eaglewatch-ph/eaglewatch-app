// The "Copies" cell of the All-records table: the Soft / Hard badges of one record from its projection row. Plain data in (a row of
// loadCopyForRecords, serialisable across the RSC boundary); a record with no projection row prints a dash, never a false "missing".
import CopyBadgeStrip from '@/components/doc201/CopyBadgeStrip'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'

export default function RecordCopyCell({ row, today }: { row: CopyStatusRow | null | undefined; today: string }) {
  if (!row) return <span className="text-gray-400" aria-label="No copy information">—</span>
  return <CopyBadgeStrip rows={[row]} today={today} />
}
