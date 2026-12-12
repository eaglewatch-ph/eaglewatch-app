import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import type { ClientIdImportHistoryRow } from './history'

// "Recent imports" under the importer (owner extra). Presentational and server-renderable: the page loads the rows after
// its own gate. Only a super admin can open the audit log, so only they get the per-row link.

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

function auditHref(importId: string): string {
  const params = new URLSearchParams({ q: 'client.ids.import', resource: `client_import:${importId}` })
  return `/dashboard/admin/audit-log?${params.toString()}`
}

/** rows = null: the history could not be read (never shown as "No imports yet."). */
export default function ImportHistoryList({ rows, isSuperAdmin }: { rows: ClientIdImportHistoryRow[] | null; isSuperAdmin: boolean }) {
  return (
    <section aria-labelledby="client-id-import-history" className="mt-8">
      <h2 id="client-id-import-history" className="text-base font-semibold text-gray-900">Recent imports</h2>
      {rows === null ? (
        <p className="mt-2 text-sm text-amber-800">Couldn&rsquo;t load import history.</p>
      ) : rows.length === 0 ? (
        <p className="mt-2 text-sm text-gray-500">No imports yet.</p>
      ) : (
        <ul className="mt-2 divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white">
          {rows.map((r, i) => (
            <li key={r.importId ?? `${r.at}-${i}`} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2 text-sm text-gray-700">
              <span className="font-medium text-gray-900"><PhtDateTime value={r.at} preset="medium" /></span>
              <span>{r.actorName}</span>
              <span>{plural(r.companiesChanged, 'company updated', 'companies updated')}</span>
              <span>{plural(r.groupsCreated, 'group created', 'groups created')}</span>
              {isSuperAdmin && r.importId && (
                <Link href={auditHref(r.importId)} className={cn(TAP_MD, 'inline-flex items-center text-blue-600 hover:text-blue-800 hover:underline md:ml-auto')}>
                  View in audit log
                </Link>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
