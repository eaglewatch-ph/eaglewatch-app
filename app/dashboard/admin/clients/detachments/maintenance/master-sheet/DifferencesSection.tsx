'use client'

import Link from 'next/link'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type DifferenceItem = {
  id: string
  kind: 'spec' | 'status'
  field: string
  label: string
  name: string
  detachmentId: string | null
  sheetValue: string | null
  appValue: string | null
  firstSeenAt: string
}
export type CheckSummary = { startedAt: string; outcome: 'running' | 'ok' | 'failed' | null; error: string | null; errorKind: string | null }

export type DifferencesProps = {
  canEdit: boolean
  /** ONE page of the open differences (already filtered by kind, field and search). */
  items: DifferenceItem[]
  latest: CheckSummary | null
  lastOk: CheckSummary | null
  /** The filters as the URL holds them; `field` is 'all' when its field has no open difference any more. */
  kind: 'all' | 'spec' | 'status'
  field: string
  /** Every field with an open difference (not just this page's), for the Field select. */
  fields: { value: string; label: string }[]
}

const dash = (v: string | null) => (v === null || v === '' ? '—' : v)

export default function DifferencesSection({ canEdit, items, latest, lastOk, kind, field, fields }: DifferencesProps) {
  const { writeParams } = useUrlParams()
  const failed = latest?.outcome === 'failed'
  const setFilter = (key: 'kind' | 'field', value: string) => writeParams((sp) => {
    if (value === 'all') sp.delete(key)
    else sp.set(key, value)
    sp.set('page', '1')
  }, { push: true })
  return (
    <section id="differences" className="space-y-3">
      {!lastOk && !failed && (
        <p className="text-sm">No check has run yet{canEdit ? ' — press Check now.' : '.'}</p>
      )}
      {lastOk && !failed && <p className="text-sm text-muted-foreground">Last check: <PhtDate instant={lastOk.startedAt} /></p>}
      {(fields.length > 0 || kind !== 'all') && (
        <div className="flex flex-wrap gap-3 text-sm">
          <label className="flex min-w-0 max-w-full items-center gap-2">Type
            <select value={kind} onChange={(e) => setFilter('kind', e.target.value)} className={cn(TAP_SELECT_MD, 'min-w-0 max-w-full rounded-md border border-input bg-background px-2 text-base md:text-sm')}>
              <option value="all">All</option><option value="spec">Job specs</option><option value="status">Status</option>
            </select>
          </label>
          <label className="flex min-w-0 max-w-full items-center gap-2">Field
            <select value={field} onChange={(e) => setFilter('field', e.target.value)} className={cn(TAP_SELECT_MD, 'min-w-0 max-w-full rounded-md border border-input bg-background px-2 text-base md:text-sm')}>
              <option value="all">All</option>
              {fields.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}
            </select>
          </label>
        </div>
      )}
      {items.length > 0 && (
        <Table>
          <TableHeader>
            <TableRow><TableHead>Site</TableHead><TableHead>What</TableHead><TableHead>Sheet</TableHead><TableHead>App</TableHead><TableHead>Since</TableHead></TableRow>
          </TableHeader>
          <TableBody>
            {items.map((i) => (
              <TableRow key={i.id}>
                <TableCell className="whitespace-normal">
                  {i.detachmentId ? (
                    <Link href={`/dashboard/admin/clients/detachments/${i.detachmentId}?tab=requirements`} className={cn(TAP_MD, 'inline-flex items-center underline')}>{i.name}</Link>
                  ) : i.name}
                </TableCell>
                <TableCell className="whitespace-normal">{i.label}</TableCell>
                <TableCell className="whitespace-normal">{dash(i.sheetValue)}</TableCell>
                <TableCell className="whitespace-normal">{dash(i.appValue)}</TableCell>
                <TableCell><PhtDate instant={i.firstSeenAt} /></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  )
}
