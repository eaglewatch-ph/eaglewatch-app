'use client'

// The order of one detachment before it is saved: also covers, date, the sheet with "Supervisor since" to correct, checks.

import { useState, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { OrderSheet } from '@/components/promotion-order/OrderSheet'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { PageHeading } from '@/components/ui/page-heading'
import { Panel } from '@/components/ui/panel'
import { formatShortDate } from '@/lib/promotion-order/format-pure'
import { promotionOrderPaths } from '@/lib/promotion-order/paths'
import type { PrintedLine } from '@/lib/promotion-order/types'
import SinceEditor from '../../../../clients/detachments/[id]/supervisors-tab/SinceEditor'
import type { PickSite } from '../../_save/load-sites'
import OrderDateField from '../../_save/OrderDateField'
import ReadinessList from '../../_save/ReadinessList'
import SaveNotices from '../../_save/SaveNotices'
import SiteTicks from '../../_save/SiteTicks'
import { useOrderSave } from '../../_save/useOrderSave'

interface Props {
  detachmentId: string
  sites: PickSite[]
  /** The detachments covered to begin with, this one first. */
  covered: string[]
  today: string
  stamp: string
  canEditSince: boolean
  /** How many detachments each person is on. */
  siteCounts: Record<string, number>
  title: string
  caption: ReactNode
  back: ReactNode
  /** Shown beside the sheet, above and below the checks. */
  above: ReactNode
  below: ReactNode
}

export default function SiteOrder(props: Props) {
  const { detachmentId, sites, today, canEditSince, siteCounts } = props
  const router = useRouter()
  const [covered, setCovered] = useState(props.covered)
  const [date, setDate] = useState(today)
  const save = useOrderSave({
    orders: [{ siteIds: covered }], orderDate: date, today, stamp: props.stamp,
    onSaved: ({ orders }) => router.replace(promotionOrderPaths.order(orders[0].id)),
  })
  const draft = save.drafts?.orders[0]

  function toggle(id: string, on: boolean) {
    save.clearError()
    setCovered(on ? [...covered, id] : covered.filter((x) => x !== id))
  }

  const sinceSlot = canEditSince && draft
    ? (line: PrintedLine) => {
      const site = draft.sites.find((s) => s.lines.some((l) => l.printNo === line.printNo && l.employeeId === line.employeeId))
      if (!site || !line.employeeId) return formatShortDate(line.supervisorSince)
      return (
        <SinceEditor key={line.employeeId} detachmentId={site.detachmentId} employeeId={line.employeeId} name={line.name}
          since={line.supervisorSince} sites={siteCounts[line.employeeId] ?? 1} today={today} canEdit />
      )
    }
    : undefined

  return (
    <>
      <PageHeading title={props.title} caption={props.caption} secondary={props.back}
        action={<Button type="button" className={TAP_MD} onClick={save.save} disabled={!save.canSave}>{save.saving ? 'Saving…' : 'Save and print'}</Button>} />
      <SaveNotices save={save} />
      <Panel>
        <div className="space-y-4">
          <OrderDateField value={date} min={save.minDate} max={save.maxDate} disabled={save.saving}
            onChange={(next) => { save.clearError(); setDate(next) }} />
          {sites.length > 1 && (
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">Also covers</legend>
              <SiteTicks sites={sites} ticked={covered} fixed={detachmentId} disabled={save.saving} onToggle={toggle} />
            </fieldset>
          )}
        </div>
      </Panel>
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-start">
        <div className="min-w-0 space-y-2">
          <p className="text-sm text-muted-foreground">Not saved yet. It gets its number, and can be printed, once you save it.</p>
          {draft && <OrderSheet order={draft} sinceSlot={sinceSlot} />}
        </div>
        <div className="min-w-0 space-y-4">
          {props.above}
          {draft && <Panel title="Check before you save"><ReadinessList items={draft.readiness} /></Panel>}
          {props.below}
        </div>
      </div>
    </>
  )
}
