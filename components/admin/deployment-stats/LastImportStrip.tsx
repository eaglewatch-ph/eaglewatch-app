// components/admin/deployment-stats/LastImportStrip.tsx
// The "Last import" strip under the statistics tab bar (P14). A server component: it reads the import state itself
// and prints plain text plus one link; `today` comes from the layout (no clock read here). Renders nothing for a
// viewer RLS gives no rows (non-admin tier), a database without import-state rows, or a read error.
import Link from 'next/link'
import { loadLastImport } from '@/lib/deployment-stats/last-import'
import { TAP_MD } from '@/lib/ui/tap-target'

export default async function LastImportStrip({ today }: { today: string }) {
  const summary = await loadLastImport(today)
  if (!summary) return null
  return (
    <p className="mt-2 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground" data-testid="last-import-strip">
      <span>{summary.text}</span>
      <span aria-hidden="true">·</span>
      <Link href={summary.changesHref} className={`inline-flex items-center text-blue-700 hover:underline ${TAP_MD}`}>
        See changes
      </Link>
    </p>
  )
}
