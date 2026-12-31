'use client'

import { useState } from 'react'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table/ResponsiveTable'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { StatusChip } from '@/components/ui/status-chip'
import { REQUIREMENT_UNITS, requirementText, type RequirementUnitId, type RequirementValues } from '@/lib/client-requirements/fields'
import type { ManagedOption, OptionListPerms } from '@/lib/option-lists/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import RequirementsEditor from './RequirementsEditor'

export type RequirementRow = {
  id: string
  name: string
  /** null = nothing recorded for this client. */
  values: RequirementValues | null
  /** Active detachments with no own value / with at least one. */
  follow: number
  own: number
  /** Units where the job-specs sheet agrees on something else. */
  differs: RequirementUnitId[]
}

type Props = {
  rows: RequirementRow[]
  canEdit: boolean
  /** `?client=<id>`: opens that client's editor. Unknown ids are ignored. */
  initialClientId: string | null
  uniform: { options: ManagedOption[]; perms: OptionListPerms; degraded: boolean } | null
}

const notSet = (r: RequirementRow) => !r.values || REQUIREMENT_UNITS.every((u) => requirementText(u.id, r.values!) === null)
const unitLabel = (id: RequirementUnitId) => REQUIREMENT_UNITS.find((u) => u.id === id)!.label

export default function RequirementsTable({ rows, canEdit, initialClientId, uniform }: Props) {
  const [search, setSearch] = useState('')
  const [onlyNotSet, setOnlyNotSet] = useState(false)
  const [openId, setOpenId] = useState(() => (canEdit && rows.some((r) => r.id === initialClientId) ? initialClientId : null))
  const open = rows.find((r) => r.id === openId) ?? null
  const shown = rows.filter((r) => r.name.toLowerCase().includes(search.trim().toLowerCase()) && (!onlyNotSet || notSet(r)))

  function close() {
    setOpenId(null)
    // Client-only URL state: drop ?client= so a reload does not reopen the editor.
    window.history.replaceState(null, '', window.location.pathname)
  }

  const columns: RTColumn<RequirementRow>[] = [
    { id: 'name', label: 'Company', card: 'name', tdClassName: 'align-top font-medium break-words', render: (r) => r.name },
    {
      id: 'sites', label: 'Detachments', card: 'fact', tdClassName: 'align-top',
      render: (r) => (r.follow + r.own ? `${r.follow} follow · ${r.own} have their own` : 'No active detachments'),
    },
    {
      id: 'sheet', label: 'Sheet', card: 'chip', tdClassName: 'align-top',
      render: (r) => r.differs.length ? (
        <div className="space-y-1">
          <StatusChip tone="warning" icon="attention">Sheet differs</StatusChip>
          <p className="break-words text-xs text-muted-foreground">{r.differs.map(unitLabel).join(', ')}</p>
        </div>
      ) : null,
    },
    ...REQUIREMENT_UNITS.map((u): RTColumn<RequirementRow> => ({
      id: u.id, label: u.label, tdClassName: 'align-top break-words',
      render: (r) => (r.values && requirementText(u.id, r.values)) ?? <span className="text-muted-foreground">Not set</span>,
    })),
    ...(canEdit ? [{
      id: 'edit', label: 'Edit', cardLabel: '', card: 'mainAction' as const, pinEnd: '6rem', tdClassName: 'align-top',
      render: (r: RequirementRow) => (
        <Button type="button" variant="outline" size="sm" className={TAP_MD} aria-label={`Edit ${r.name}`} onClick={() => setOpenId(r.id)}>Edit</Button>
      ),
    }] : []),
  ]

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Input type="search" aria-label="Search companies" placeholder="Search company" value={search}
          onChange={(e) => setSearch(e.target.value)} className={cn(TAP_MD, 'w-full sm:w-72')} />
        <Button type="button" variant={onlyNotSet ? 'default' : 'outline'} aria-pressed={onlyNotSet} className={TAP_MD}
          onClick={() => setOnlyNotSet((v) => !v)}>
          Not set yet ({rows.filter(notSet).length})
        </Button>
      </div>
      <ResponsiveTable
        columns={columns}
        rows={shown}
        rowKey={(r) => r.id}
        cardVariant="list"
        tableMinWidth="100rem"
        emptyState={rows.length
          ? <EmptyState kind="no-match" message="No company matches." onClearFilters={() => { setSearch(''); setOnlyNotSet(false) }} />
          : <EmptyState kind="nothing-yet" message="No companies yet." />}
      />
      {open && <RequirementsEditor key={open.id} clientId={open.id} clientName={open.name} uniform={uniform} onClose={close} />}
    </div>
  )
}
