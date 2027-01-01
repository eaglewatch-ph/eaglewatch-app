'use client'

// One or many new orders: which detachments, which of them share an order, the date, what is missing and each sheet.

import { useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { OrderSheet } from '@/components/promotion-order/OrderSheet'
import { Button, buttonVariants } from '@/components/ui/button'
import { PageHeading } from '@/components/ui/page-heading'
import { Panel } from '@/components/ui/panel'
import { changeText } from '@/lib/promotion-order/change-text'
import { promotionOrderPaths } from '@/lib/promotion-order/paths'
import type { OrderDraft } from '@/lib/promotion-order/types'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { PickSite } from '../_save/load-sites'
import OrderDateField from '../_save/OrderDateField'
import ReadinessList from '../_save/ReadinessList'
import SaveNotices from '../_save/SaveNotices'
import SiteTicks from '../_save/SiteTicks'
import { useOrderSave } from '../_save/useOrderSave'

interface Props {
  sites: PickSite[]
  /** The orders to begin with, each its detachment ids. */
  proposed: string[][]
  commander: string | null
  today: string
  stamp: string
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

export default function MakeOrders({ sites, proposed, commander, today, stamp }: Props) {
  const router = useRouter()
  const [groups, setGroups] = useState(proposed)
  const [date, setDate] = useState(today)
  const save = useOrderSave({
    orders: groups.map((siteIds) => ({ siteIds })), orderDate: date, today, stamp,
    onSaved: ({ requestKey, orders }) => router.replace(orders.length === 1
      ? promotionOrderPaths.order(orders[0].id)
      : `${promotionOrderPaths.make([])}?saved=${requestKey}`),
  })

  const ticked = groups.flat()
  const byId = new Map(sites.map((s) => [s.id, s]))
  const nameOf = (id: string) => byId.get(id)?.name ?? ''

  function change(next: string[][]) {
    save.clearError()
    setGroups(next.filter((g) => g.length > 0))
  }

  function toggle(id: string, on: boolean) {
    if (!on) return change(groups.map((g) => g.filter((x) => x !== id)))
    const added = [id, ...sites.filter((s) => s.mainId === id && !ticked.includes(s.id)).map((s) => s.id)]
    const mainId = byId.get(id)?.mainId
    const ofMain = groups.findIndex((g) => !!mainId && g.includes(mainId))
    change(ofMain < 0 ? [...groups, added] : groups.map((g, i) => (i === ofMain ? [...g, ...added] : g)))
  }

  const split = (i: number) => change(groups.flatMap((g, j) => (j === i ? g.map((id) => [id]) : [g])))
  const join = (i: number, other: number) =>
    change(groups.flatMap((g, j) => (j === other ? [] : [j === i ? [...g, ...groups[other]] : g])))

  const draftOf = (group: string[]) => save.drafts?.orders.find((o) =>
    o.sites.length === group.length && o.sites.every((s) => group.includes(s.detachmentId)))
  const officers = save.drafts?.orders[0]?.signatures

  return (
    <>
      <PageHeading
        title={commander ? `Make orders for ${commander}` : 'Make orders'}
        caption={`${plural(ticked.length, 'detachment')}, ${plural(groups.length, 'order')}`}
        action={(
          <Button type="button" className={TAP_MD} onClick={save.save} disabled={!save.canSave}>
            {save.saving ? 'Saving…' : groups.length > 1 ? `Save ${groups.length} orders and print` : 'Save and print'}
          </Button>
        )}
        secondary={<Link href={promotionOrderPaths.list} className={cn(buttonVariants({ variant: 'outline' }), TAP_MD, 'inline-flex items-center')}>Back to the list</Link>}
      />
      <SaveNotices save={save} />

      <Panel title="Detachments">
        <SiteTicks sites={sites} ticked={ticked} disabled={save.saving} onToggle={toggle} />
      </Panel>

      <Panel>
        <OrderDateField value={date} min={save.minDate} max={save.maxDate} disabled={save.saving}
          onChange={(next) => { save.clearError(); setDate(next) }} />
        {officers && (
          <details className="mt-3 text-sm">
            <summary className={cn(TAP_MD, 'flex cursor-pointer items-center')}>Signatories: {plural(officers.length, 'officer')}, see names</summary>
            <ul className="space-y-1">
              {officers.map((o, i) => <li key={i} className="break-words">{o.roleLabel}: {o.name || 'no name'}{o.title ? `, ${o.title}` : ''}</li>)}
            </ul>
          </details>
        )}
      </Panel>

      {groups.map((group, i) => (
        <OrderCard key={group[0]} index={i} names={group.map(nameOf)} draft={draftOf(group)} disabled={save.saving}
          sameAsLastTime={group.length > 1 && group.every((id) => byId.get(id)?.lastOrderId && byId.get(id)?.lastOrderId === byId.get(group[0])?.lastOrderId)}
          others={groups.flatMap((g, j) => (j === i ? [] : [{ index: j, names: g.map(nameOf).join(', ') }]))}
          onSplit={() => split(i)} onJoin={(other) => join(i, other)} />
      ))}
    </>
  )
}

function OrderCard({ index, names, draft, disabled, sameAsLastTime, others, onSplit, onJoin }: {
  index: number
  names: string[]
  draft: OrderDraft | undefined
  disabled: boolean
  sameAsLastTime: boolean
  others: { index: number; names: string }[]
  onSplit: () => void
  onJoin: (other: number) => void
}) {
  const [open, setOpen] = useState(false)
  const people = draft ? new Set(draft.sites.flatMap((s) => s.lines.map((l) => l.employeeId))).size : null
  return (
    <Panel
      title={`Order ${index + 1}${people === null ? '' : ` · ${people} ${people === 1 ? 'person' : 'people'}`}`}
      actions={draft && (
        <Button type="button" variant="outline" aria-expanded={open} onClick={() => setOpen(!open)} className={TAP_MD}>
          {open ? 'Hide the sheet' : 'See the sheet'}
        </Button>
      )}
    >
      <div className="space-y-3">
        <p className="break-words font-medium">{names.join(', ')}</p>
        {(names.length > 1 || others.length > 0) && (
          <div className="flex flex-col gap-2 text-sm md:flex-row md:flex-wrap md:items-center">
            {sameAsLastTime && <span>Last time these were on one order.</span>}
            {names.length > 1 && (
              <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={onSplit} className={TAP_MD}>Split them</Button>
            )}
            {others.length > 0 && (
              <select aria-label={`Join order ${index + 1} with another order`} value="" disabled={disabled}
                onChange={(e) => onJoin(Number(e.target.value))}
                className={cn(TAP_SELECT_MD, 'w-full min-w-0 rounded-md border bg-card px-2 text-base md:w-auto md:max-w-md md:text-sm')}>
                <option value="" disabled>Join with another order…</option>
                {others.map((o) => <option key={o.index} value={o.index}>Order {o.index + 1}: {o.names}</option>)}
              </select>
            )}
          </div>
        )}
        {draft && (
          <>
            <div className="text-sm">
              {draft.changes === null ? <p>First order.</p>
                : draft.changes.length === 0 ? <p>Nothing is different from the last order.</p>
                  : (
                    <>
                      <p>Changes from the last order:</p>
                      <ul className="list-disc pl-5">{draft.changes.map((c, i) => <li key={i} className="break-words">{changeText(c)}</li>)}</ul>
                    </>
                  )}
            </div>
            <ReadinessList items={draft.readiness} />
            {open && <OrderSheet order={draft} />}
          </>
        )}
      </div>
    </Panel>
  )
}
