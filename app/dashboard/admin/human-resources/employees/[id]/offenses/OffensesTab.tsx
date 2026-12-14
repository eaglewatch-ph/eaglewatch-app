// app/dashboard/admin/human-resources/employees/[id]/offenses/OffensesTab.tsx
'use client'

import Link from 'next/link'
import RecordTabShell from '../_shared/RecordTabShell'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { StatusChip } from '@/components/ui/status-chip'
import { PhtDate } from '@/components/datetime/PhtDate'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { EmployeeOffenseRow } from './queries'
import OffenseForm from './OffenseForm'
import DeleteOffenseButton from './DeleteOffenseButton'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'

const day = (d: string | null) => (d ? <PhtDate ymd={d} /> : '—')

/** The Offenses or the Warnings table: phone list cards, a table from md with Edit / delete pinned right. Rows are plain data (this is the client side of the tab). */
function OffenseRecordsTable({
  rows, kind, employeeId, canEdit, tabParam,
}: {
  rows: EmployeeOffenseRow[]
  kind: 'offense' | 'warning'
  employeeId: string
  canEdit: boolean
  tabParam: string
}) {
  const columns: RTColumn<EmployeeOffenseRow>[] = [
    { id: 'reported', label: 'Date reported', card: 'fact', tdClassName: 'whitespace-nowrap', render: (r) => day(r.date_reported) },
    {
      id: 'deviation',
      label: kind === 'offense' ? 'Offense / violation' : 'Warning',
      card: 'name',
      render: (r) => (
        <>
          <span className="break-words">{r.deviation}</span>
          {r.is_past_employment && <StatusChip tone="warning" className="ml-2">Prior employment</StatusChip>}
        </>
      ),
    },
    { id: 'detachment', label: 'Detachment', render: (r) => r.detachment_name ?? '—' },
    ...(kind === 'offense'
      ? [{ id: 'served', label: 'Date served', tdClassName: 'whitespace-nowrap', render: (r: EmployeeOffenseRow) => day(r.date_served) } satisfies RTColumn<EmployeeOffenseRow>]
      : []),
    { id: 'remarks', label: 'Remarks', render: (r) => <span className="break-words text-xs text-muted-foreground">{r.remarks ?? '—'}</span> },
    ...(canEdit
      ? [{
          id: 'actions',
          label: 'Actions',
          cardLabel: '',
          card: 'mainAction',
          pinEnd: '9rem',
          tdClassName: 'whitespace-nowrap',
          render: (r: EmployeeOffenseRow) => (
            <span className="inline-flex items-center gap-2 text-xs">
              <Link href={`${tabParam}&edit=${r.id}`} className={cn('inline-flex items-center text-link hover:underline', TAP_MD)}>
                Edit
              </Link>
              <DeleteOffenseButton employeeId={employeeId} id={r.id} />
            </span>
          ),
        } satisfies RTColumn<EmployeeOffenseRow>]
      : []),
  ]
  // ResponsiveTable's thead is uppercase; headers here are sentence case, so every column opts out through thClassName.
  const sentenceCase = columns.map((c) => ({ ...c, thClassName: cn('normal-case tracking-normal', c.thClassName) }))
  return <ResponsiveTable columns={sentenceCase} rows={rows} rowKey={(r) => r.id} cardVariant="list" />
}

export default function OffensesTab({
  employeeId,
  rows,
  canEdit,
  showForm,
  editRow,
}: {
  employeeId: string
  /** null = the read failed. */
  rows: EmployeeOffenseRow[] | null
  canEdit: boolean
  showForm: boolean
  editRow: EmployeeOffenseRow | null
}) {
  // A failed read shows only the alert: no "No offenses on record.", no "(0)" count and no Add form for a list that did not load.
  if (rows === null) return <LoadFailedAlert what="the offenses and warnings" />
  const offenses = rows.filter((r) => r.kind === 'offense')
  const warnings = rows.filter((r) => r.kind === 'warning')

  // Base tab href for Edit links — must be a static string for RSC (no usePathname here).
  // Page renders this server-side; the tab param is always present when the panel loads.
  const tabParam = `?tab=offenses`

  const form =
    (showForm || editRow) && canEdit ? (
      <OffenseForm employeeId={employeeId} existing={editRow ?? null} />
    ) : undefined

  return (
    <RecordTabShell
      title="Offenses & Warnings"
      slug="offenses"
      count={rows.length}
      canEdit={canEdit}
      form={form}
    >
      {/* Offenses section */}
      <section>
        <h4 className="text-sm font-medium text-muted-foreground mb-2">
          Offenses ({offenses.length})
        </h4>
        {offenses.length === 0 ? (
          <p className="text-sm text-muted-foreground">No offenses on record.</p>
        ) : (
          <OffenseRecordsTable rows={offenses} kind="offense" employeeId={employeeId} canEdit={canEdit} tabParam={tabParam} />
        )}
      </section>

      {/* Warnings section */}
      <section className="mt-4">
        <h4 className="text-sm font-medium text-muted-foreground mb-2">
          Warnings ({warnings.length})
        </h4>
        {warnings.length === 0 ? (
          <p className="text-sm text-muted-foreground">No warnings on record.</p>
        ) : (
          <OffenseRecordsTable rows={warnings} kind="warning" employeeId={employeeId} canEdit={canEdit} tabParam={tabParam} />
        )}
      </section>
    </RecordTabShell>
  )
}
