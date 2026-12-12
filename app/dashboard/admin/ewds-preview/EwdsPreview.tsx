'use client'

import { useState } from 'react'
import { MoreHorizontal } from 'lucide-react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { ListCard } from '@/components/ui/list-card'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { Panel } from '@/components/ui/panel'
import { PageHeading } from '@/components/ui/page-heading'
import { StatusChip } from '@/components/ui/status-chip'
import { TAP_ALWAYS, TAP_ICON_ALWAYS } from '@/lib/ui/tap-target'

// Synthetic data only: invented names, 0900 phone numbers.
type Guard = { id: string; name: string; code: string; status: 'Active' | 'On leave' | 'Overdue'; detachment: string; phone: string; remarks: string | null }
const GUARDS: Guard[] = [
  { id: '1', name: 'Test Guard One', code: 'TG-0001', status: 'Active', detachment: 'Sample Mall North', phone: '09000000001', remarks: null },
  { id: '2', name: 'Test Guard Two', code: 'TG-0002', status: 'On leave', detachment: 'Sample Tower East', phone: '09000000002', remarks: 'Back on the 15th' },
  { id: '3', name: 'Test Guard Three', code: 'TG-0003', status: 'Overdue', detachment: 'Sample Warehouse Complex South', phone: '09000000003', remarks: '' },
  { id: '4', name: 'Test Guard Four', code: 'TG-0004', status: 'Active', detachment: 'Sample Mall North', phone: '09000000004', remarks: 'Night shift only' },
]
const TONE = { Active: 'success', 'On leave': 'warning', Overdue: 'danger' } as const

const COLUMNS: RTColumn<Guard>[] = [
  { id: 'name', label: 'Name', render: (g) => <span className="font-medium">{g.name}</span>, card: 'name' },
  { id: 'code', label: 'Code', render: (g) => <span className="font-mono text-xs">{g.code}</span>, card: 'code' },
  { id: 'status', label: 'Status', render: (g) => <StatusChip tone={TONE[g.status]}>{g.status}</StatusChip>, card: 'chip' },
  { id: 'detachment', label: 'Detachment', render: (g) => g.detachment, card: 'fact' },
  {
    id: 'action', label: 'Main action', card: 'mainAction',
    render: (g) => <Button type="button" className={TAP_ALWAYS} onClick={() => {}}>Review {g.code}</Button>,
  },
  {
    id: 'menu', label: '', card: 'menu',
    render: () => (
      <Button type="button" variant="outline" className={TAP_ICON_ALWAYS} aria-label="Action">
        <MoreHorizontal aria-hidden="true" />
      </Button>
    ),
  },
  { id: 'phone', label: 'Phone', render: (g) => g.phone },
  { id: 'remarks', label: 'Remarks', render: (g) => g.remarks, cardRender: (g) => g.remarks },
]

export default function EwdsPreview() {
  const [confirm, setConfirm] = useState<null | 'default' | 'destructive'>(null)
  const [cleared, setCleared] = useState(0)
  return (
    <div className="mx-auto max-w-5xl space-y-8 px-4 py-6">
      <PageHeading
        title="EWDS preview"
        caption="Development only. Every shared piece in every state, with invented data."
        action={<Button type="button" className={TAP_ALWAYS}>Main action</Button>}
        secondary={<Button type="button" variant="outline" className={TAP_ALWAYS}>Export</Button>}
      />

      <Panel title="Status chips" actions={<Button type="button" variant="outline" className={TAP_ALWAYS}>Panel action</Button>}>
        <div className="flex flex-wrap items-center gap-2">
          <StatusChip tone="success">Approved</StatusChip>
          <StatusChip tone="warning">Pending</StatusChip>
          <StatusChip tone="warning" icon="attention">Needs review</StatusChip>
          <StatusChip tone="danger">Overdue 3</StatusChip>
          <StatusChip tone="info">New</StatusChip>
          <StatusChip tone="neutral">Archived</StatusChip>
        </div>
      </Panel>

      <Panel title="Page heading without an action">
        <PageHeading title="A page with only a title" />
      </Panel>

      <Panel title="Empty states">
        <div className="grid gap-4 md:grid-cols-2">
          <div className="rounded-lg border">
            <EmptyState kind="nothing-yet" message="No movement requests yet. They appear here once a supervisor files one." />
          </div>
          <div className="rounded-lg border">
            <EmptyState kind="no-match" message="No guards match these filters." onClearFilters={() => setCleared((n) => n + 1)} />
          </div>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">Clear filters pressed {cleared} times.</p>
      </Panel>

      <Panel title="Load failed">
        <LoadFailedAlert what="the document list" />
      </Panel>

      <Panel title="List cards">
        <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
          <ListCard
            name="Test Guard With A Very Long Multi Word Name And Detachment Assignment"
            code="TG-0001-ABCDEFGHIJKLMNOPQRSTUVWXYZ-0123456789-ABCDEFGHIJKLMNOPQRSTUV"
            chips={[<StatusChip key="a" tone="success">Active</StatusChip>, <StatusChip key="b" tone="warning" icon="attention">Needs review</StatusChip>]}
            fact="Sample Warehouse Complex South, night shift, since 1 Oct"
            mainAction={<Button type="button" className={TAP_ALWAYS}>Review</Button>}
            menu={<Button type="button" variant="outline" className={TAP_ICON_ALWAYS} aria-label="Action"><MoreHorizontal aria-hidden="true" /></Button>}
            details={[
              { label: 'Detachment', value: 'Sample Warehouse Complex South' },
              { label: 'Phone', value: '09000000001' },
              { label: 'Remarks', value: null },
            ]}
          />
          <ListCard
            name="Test Guard Two"
            code="TG-0002"
            chips={[<StatusChip key="a" tone="neutral">Archived</StatusChip>]}
            fact="Viewer with no allowed actions"
            details={[{ label: 'Phone', value: '09000000002' }, { label: 'Remarks', value: 'Read only' }]}
            detailsDefaultOpen
          />
          <ListCard
            name="Test Guard Three"
            code="TG-0003"
            chips={[<StatusChip key="a" tone="danger">Overdue 3</StatusChip>]}
            fact="Sample Mall North"
            mainAction={<Button type="button" className={TAP_ALWAYS} disabled>Approve</Button>}
            disabledReason="Another supervisor is already reviewing this request."
            details={[{ label: 'Phone', value: '09000000003' }]}
          />
        </div>
      </Panel>

      <Panel title="Responsive table with the list card view">
        <ResponsiveTable
          columns={COLUMNS}
          rows={GUARDS}
          rowKey={(g) => g.id}
          cardVariant="list"
          emptyState={<EmptyState kind="nothing-yet" message="No guards yet." />}
        />
      </Panel>

      <Panel title="Confirm dialog">
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" className={TAP_ALWAYS} onClick={() => setConfirm('default')}>Open default confirm</Button>
          <Button type="button" variant="outline" className={TAP_ALWAYS} onClick={() => setConfirm('destructive')}>Open destructive confirm</Button>
        </div>
      </Panel>
      <ConfirmActionDialog
        open={confirm !== null}
        onOpenChange={(o) => { if (!o) setConfirm(null) }}
        title={confirm === 'destructive' ? 'Delete this request?' : 'Send this request?'}
        description="Nothing happens in this preview."
        confirmLabel={confirm === 'destructive' ? 'Delete request' : 'Send request'}
        confirmVariant={confirm === 'destructive' ? 'destructive' : 'default'}
        onConfirm={() => setConfirm(null)}
      />
    </div>
  )
}
