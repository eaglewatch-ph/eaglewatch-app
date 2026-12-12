'use client'
// app/dashboard/admin/human-resources/experience/awol-90d/Awol90Table.tsx
// The guard-level drill table: every early AWOL behind the charts above, one
// row each. Mirrors ExperienceTables' columns/export conventions but pages in
// LOCAL state, not the URL: nothing server-side reads a page param (unlike the
// parent page's gained_page/lost_page), so a router.replace here would re-run
// the whole loadAwol90 round-trip per click just to re-send identical props —
// and a stale bookmarked ?page= beyond the shrunken row count would render a
// false "no AWOLs" empty state.
import { useState } from 'react'
import Link from 'next/link'
import { Download } from 'lucide-react'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { AwolGuardRow } from '@/lib/experience/awol90'

const PER_PAGE = 25
const EXPORT_HREF = '/dashboard/admin/human-resources/experience/awol-90d/export?type=guards'
const profileHref = (id: string) => `/dashboard/admin/human-resources/employees/${id}`

const columns: RTColumn<AwolGuardRow>[] = [
  { id: 'name', label: 'Name', card: 'primary', render: r => <Link href={profileHref(r.id)} className={cn('text-blue-600 hover:underline inline-flex items-center', TAP_MD)}>{r.name}</Link> },
  { id: 'code', label: 'Code', render: r => r.code ?? '—' },
  { id: 'hireDate', label: 'Hired', render: r => r.hireDate },
  { id: 'exitDate', label: 'AWOL', render: r => r.exitDate },
  { id: 'daysToAwol', label: 'Days on post', align: 'right', render: r => <span className="font-semibold text-red-600">{r.daysToAwol}</span> },
  { id: 'detachment', label: 'Detachment', render: r => r.detachment },
  { id: 'client', label: 'Client', render: r => r.client ?? '—' },
]

export function Awol90Table({ rows }: { rows: AwolGuardRow[] }) {
  const [rawPage, setPage] = useState(1)
  const pages = Math.max(1, Math.ceil(rows.length / PER_PAGE))
  const page = Math.min(Math.max(1, rawPage), pages)
  const slice = rows.slice((page - 1) * PER_PAGE, page * PER_PAGE)

  return (
    <div className="rounded-lg border bg-white p-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-gray-800">Early AWOLs — every guard ({rows.length})</h2>
        <a href={EXPORT_HREF} download
          className={cn('inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50', TAP_MD)}>
          <Download className="size-3.5" aria-hidden />Export CSV
        </a>
      </div>
      <ResponsiveTable columns={columns} rows={slice} rowKey={r => r.id}
        emptyState={<p className="py-6 text-center text-sm text-gray-400">No permanent AWOLs inside the first 90 days in the last 12 months.</p>} />
      <div className="flex items-center justify-between px-1 pt-2 text-sm text-gray-600">
        <span>{rows.length} total</span>
        <span className="flex items-center gap-2">
          <button disabled={page <= 1} onClick={() => setPage(page - 1)}
            className={cn('rounded border px-2 py-1 disabled:opacity-40', TAP_MD)}>Prev</button>
          <span>Page {page} / {pages}</span>
          <button disabled={page >= pages} onClick={() => setPage(page + 1)}
            className={cn('rounded border px-2 py-1 disabled:opacity-40', TAP_MD)}>Next</button>
        </span>
      </div>
    </div>
  )
}
