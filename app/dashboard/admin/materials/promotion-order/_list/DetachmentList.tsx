'use client'

// The "Detachments" tab of Materials > Promotion Order: every detachment with someone to list, grouped under its commander.
// All rows are here, so the filters work on the page and only keep the address in step.
import { useState } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { MoreHorizontal } from 'lucide-react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDate } from '@/components/datetime/PhtDate'
import { orderName, signedText, SITE_STATUS, SiteStatusChip, waitingText } from '@/components/promotion-order/OrderStatusChip'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button, buttonVariants } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { LinkTabs } from '@/components/ui/link-tabs'
import { ListCard } from '@/components/ui/list-card'
import { PageHeading } from '@/components/ui/page-heading'
import { StatusChip } from '@/components/ui/status-chip'
import { Textarea } from '@/components/ui/textarea'
import { changeText } from '@/lib/promotion-order/change-text'
import type { PromotionList, PromotionListSite } from '@/lib/promotion-order/list-build'
import { promotionOrderPaths } from '@/lib/promotion-order/paths'
import type { SiteStatus } from '@/lib/promotion-order/types'
import { TAP_ALWAYS, TAP_ICON_ALWAYS, TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { useRecordWrite } from '@/lib/ui/use-record-write'
import { useUrlDraft } from '@/lib/use-url-draft'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { waivePromotionChange } from '../actions'
import { PROMOTION_TABS } from './tabs'
import { filterSites, groupByCommander, NO_COMMANDER, orderCount, type ListFilters } from './view'

const STATUSES: SiteStatus[] = ['none', 'outdated', 'waiting', 'signed']
const SELECT = cn(TAP_SELECT_MD, 'w-full rounded-md border border-input bg-background px-2 text-base md:w-auto md:text-sm')
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

export interface DetachmentListProps {
  list: PromotionList
  /** Edit of Materials: Make orders, ticks, Upload signed copy, No new order needed. */
  canEdit: boolean
  showSignatories: boolean
  /** View of Human Resources, where missing dates are filled in. */
  canFillDates: boolean
}

export default function DetachmentList({ list, canEdit, showSignatories, canFillDates }: DetachmentListProps) {
  const params = useSearchParams()
  const { writeParams } = useUrlParams()
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set())
  const [tickHint, setTickHint] = useState(false)
  const [opened, setWaiving] = useState<PromotionListSite | null>(null)
  const [reason, setReason] = useState('')
  const { write, pending, error, setError } = useRecordWrite()

  const set = (key: string, value: string) =>
    writeParams((sp) => { if (value) sp.set(key, value); else sp.delete(key) }, { shallow: true })
  const search = useUrlDraft(params.get('find') ?? '', (v) => set('find', v), { debounceMs: 300 })
  const box = params.get('box')
  const filters: ListFilters = {
    find: search.draft,
    status: STATUSES.find((s) => s === box) ?? null,
    client: params.get('cid') ?? '',
    area: params.get('area') ?? '',
    commander: params.get('cmd') ?? '',
  }
  const clearFilters = () => {
    search.setDraft('')
    search.markCommitted('')
    search.cancelPendingCommit()
    writeParams((sp) => { for (const k of ['find', 'box', 'cid', 'area', 'cmd']) sp.delete(k) }, { shallow: true })
  }

  const shown = filterSites(list.sites, filters)
  const groups = groupByCommander(shown)
  const tickedSites = list.sites.filter((s) => ticked.has(s.id))
  const makeHref = promotionOrderPaths.make(tickedSites.map((s) => s.id))
  const toggle = (ids: string[], on: boolean) => {
    setTickHint(false)
    setTicked((was) => {
      const next = new Set(was)
      for (const id of ids) if (on) next.add(id); else next.delete(id)
      return next
    })
  }

  const unique = (values: (string | null)[]) => [...new Set(values.filter((v): v is string => !!v))].sort((a, b) => a.localeCompare(b))
  const commanders = groupByCommander(list.sites)

  // The row as it is now: after a refusal the page is read again, and the dialog shows and sends what that read found.
  const waiving = opened && (list.sites.find((s) => s.id === opened.id) ?? opened)
  const openWaive = (site: PromotionListSite) => { setReason(''); setError(null); setWaiving(site) }
  const saveWaive = () => {
    const newest = waiving?.status.newest
    const fingerprint = waiving?.status.fingerprint
    if (!waiving || !newest || !fingerprint) return
    write(
      () => waivePromotionChange({ detachmentId: waiving.id, orderId: newest.id, fingerprint, reason: reason.trim() }),
      () => setWaiving(null),
    )
  }

  const tick = (label: string, ids: string[]) => (
    // tap-ok: the label around the box is the 44 px target
    <label className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center md:min-h-0 md:min-w-0">
      <input type="checkbox" className="size-5 md:size-4" aria-label={label}
        checked={ids.every((id) => ticked.has(id))} onChange={(e) => toggle(ids, e.target.checked)} />
    </label>
  )

  return (
    <div className="space-y-4">
      <PageHeading
        title="Promotion orders"
        caption={`${list.counts.signed} of ${count(list.sites.length, 'detachment')} are signed and up to date`}
        secondary={showSignatories ? (
          <Link href={promotionOrderPaths.signatories} className={cn(buttonVariants({ variant: 'outline' }), TAP_MD, 'inline-flex items-center')}>Signatories</Link>
        ) : undefined}
        action={!canEdit ? undefined : tickedSites.length > 0 ? (
          <Link href={makeHref} className={cn(buttonVariants(), TAP_MD, 'inline-flex items-center')}>Make orders</Link>
        ) : (
          <Button type="button" className={TAP_MD} onClick={() => setTickHint(true)}>Make orders</Button>
        )}
      />
      {tickHint && <p role="status" className="text-sm">Tick the detachments you want orders for, then press Make orders.</p>}
      <LinkTabs label="Promotion order views" current="detachments" items={PROMOTION_TABS} />

      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        {STATUSES.map((s) => (
          <button key={s} type="button" aria-pressed={filters.status === s} onClick={() => set('box', filters.status === s ? '' : s)}
            className={cn('flex min-h-[44px] touch-manipulation flex-col items-start gap-1 rounded-lg border bg-card p-3 text-left',
              filters.status === s && 'border-primary ring-2 ring-primary')}>
            <span className="text-2xl font-bold">{list.counts[s]}</span>
            <StatusChip tone={SITE_STATUS[s].tone} icon={SITE_STATUS[s].icon}>{SITE_STATUS[s].text}</StatusChip>
          </button>
        ))}
      </div>

      <div className="flex flex-col gap-2 md:flex-row md:flex-wrap">
        <Input type="search" value={search.draft} onChange={(e) => search.setDraft(e.target.value)}
          aria-label="Search detachment, commander or order number" placeholder="Search detachment, commander or order number"
          className={cn(TAP_MD, 'md:w-96')} />
        <select aria-label="Client" className={SELECT} value={filters.client} onChange={(e) => set('cid', e.target.value)}>
          <option value="">All clients</option>
          {unique(list.sites.map((s) => s.clientName)).map((v) => <option key={v} value={v}>{v}</option>)}
        </select>
        <select aria-label="Area" className={SELECT} value={filters.area} onChange={(e) => set('area', e.target.value)}>
          <option value="">All areas</option>
          {unique(list.sites.map((s) => s.area)).map((v) => <option key={v} value={v}>{v}</option>)}
        </select>
        <select aria-label="Commander" className={SELECT} value={filters.commander} onChange={(e) => set('cmd', e.target.value)}>
          <option value="">All commanders</option>
          {commanders.map((g) => <option key={g.id} value={g.id}>{g.name ?? 'No commander'}</option>)}
        </select>
      </div>

      {list.withoutSupervisorSince > 0 && (
        <Alert>
          <AlertDescription className="break-words">
            <span>
              {list.withoutSupervisorSince === 1 ? '1 supervisor has' : `${list.withoutSupervisorSince} supervisors have`} no
              &quot;Supervisor since&quot; date.
            </span>
            {canFillDates && (
              <Link href="/dashboard/admin/human-resources/supervisors?view=incomplete" className={cn(TAP_MD, 'inline-flex items-center text-link underline')}>
                Fill them in on one page
              </Link>
            )}
          </AlertDescription>
        </Alert>
      )}

      {canEdit && tickedSites.length > 0 && (
        <div role="status" className="flex flex-col gap-2 rounded-lg border bg-card p-3 md:flex-row md:items-center">
          <p className="min-w-0 flex-1 text-sm">
            <strong>{count(tickedSites.length, 'site')} ticked = {count(orderCount(tickedSites), 'order')}</strong>
            {orderCount(tickedSites) < tickedSites.length && '. Sites on the same order stay together.'}
          </p>
          <Button type="button" variant="outline" className={TAP_MD} onClick={() => setTicked(new Set())}>Clear</Button>
          <Link href={makeHref} className={cn(buttonVariants({ variant: 'outline' }), TAP_MD, 'inline-flex items-center')}>Make these orders</Link>
        </div>
      )}

      {list.sites.length === 0 ? (
        <EmptyState kind="nothing-yet" message="No detachment has anyone to put on an order yet." />
      ) : shown.length === 0 ? (
        <EmptyState kind="no-match" message="No detachment matches these filters." onClearFilters={clearFilters} />
      ) : (
        <>
          <div className="hidden overflow-x-auto rounded-lg border bg-card md:block">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-muted-foreground">
                  {canEdit && <th className="w-10 px-2 py-2"><span className="sr-only">Tick</span></th>}
                  {['Detachment', 'People', 'Status', 'Order', 'What changed since'].map((h) => <th key={h} className="px-2 py-2 font-medium">{h}</th>)}
                  <th className="px-2 py-2"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              {groups.map((g) => (
                <tbody key={g.id}>
                  <tr className="border-b bg-muted">
                    {canEdit && <td className="px-2 py-1">{tick(`Tick all sites of ${g.name ?? 'no commander'}`, g.sites.map((s) => s.id))}</td>}
                    <th colSpan={6} scope="colgroup" className="px-2 py-1 text-left font-semibold">
                      {g.name ? `Commander: ${g.name}` : 'No commander'} · {count(g.sites.length, 'site')}
                    </th>
                  </tr>
                  {g.sites.map((site) => (
                    <tr key={site.id} className="border-b align-top last:border-0">
                      {canEdit && <td className="px-2 py-2">{tick(`Tick ${site.name}`, [site.id])}</td>}
                      <td className="min-w-40 break-words px-2 py-2"><SiteName site={site} /></td>
                      <td className="px-2 py-2">{site.people.length}</td>
                      <td className="px-2 py-2"><StatusCell site={site} /></td>
                      <td className="px-2 py-2"><OrderCell site={site} /></td>
                      <td className="min-w-48 break-words px-2 py-2"><ChangeCell site={site} /></td>
                      <td className="px-2 py-2">
                        <div className="flex items-center justify-end gap-2">
                          <RowAction site={site} canEdit={canEdit} />
                          <RowMenu site={site} canEdit={canEdit} onWaive={openWaive} />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              ))}
            </table>
          </div>

          <div className="space-y-4 md:hidden">
            {groups.map((g) => (
              <section key={g.id} className="space-y-2">
                <div className="flex items-center gap-2">
                  {canEdit && tick(`Tick all sites of ${g.name ?? 'no commander'}`, g.sites.map((s) => s.id))}
                  <h2 className="min-w-0 break-words text-sm font-semibold">
                    {g.name ? `Commander: ${g.name}` : 'No commander'} · {count(g.sites.length, 'site')}
                  </h2>
                </div>
                {g.sites.map((site) => (
                  <ListCard
                    key={site.id}
                    name={<SiteName site={site} />}
                    nameAction={canEdit ? tick(`Tick ${site.name}`, [site.id]) : undefined}
                    chips={[<SiteStatusChip key="s" status={site.status.status} />]}
                    fact={<><SignedLine site={site} /><OrderCell site={site} /></>}
                    mainAction={<RowAction site={site} canEdit={canEdit} />}
                    menu={<RowMenu site={site} canEdit={canEdit} onWaive={openWaive} />}
                    details={[
                      { id: 'people', label: 'People', value: site.people.length },
                      { id: 'changes', label: 'What changed', value: <ChangeCell site={site} /> },
                    ]}
                  />
                ))}
              </section>
            ))}
          </div>
        </>
      )}

      <ConfirmActionDialog
        open={!!waiving}
        onOpenChange={(open) => { if (!open) setWaiving(null) }}
        title="No new order needed?"
        description={waiving ? `${waiving.name} keeps its newest order. Another change later asks for a new order again.` : ''}
        confirmLabel="Save"
        pendingLabel="Saving…"
        pending={pending}
        confirmDisabled={!reason.trim() || !waiving?.status.fingerprint}
        onConfirm={saveWaive}
      >
        <ul className="max-h-40 overflow-y-auto break-words text-sm">
          {waiving?.status.changes.map((c, i) => <li key={i}>{changeText(c)}</li>)}
        </ul>
        <label className="block space-y-1 text-sm font-medium">
          Reason
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} className="text-base md:text-sm" />
        </label>
        {error && <p role="alert" className="text-sm text-danger-fg">{error}</p>}
      </ConfirmActionDialog>
    </div>
  )
}

function SiteName({ site }: { site: PromotionListSite }) {
  return (
    <div className="min-w-0">
      <div className="font-medium">{site.name}</div>
      <div className="text-xs font-normal text-muted-foreground">{[site.clientName, site.area].filter(Boolean).join(' · ')}</div>
      {site.onMainOrder && <div className="text-xs font-normal text-muted-foreground">On the main&apos;s order</div>}
      {site.commander.kind === 'several' && (
        <div className="text-xs font-normal text-warning-fg">{site.commander.all.length} Detachment Commanders</div>
      )}
    </div>
  )
}

function SignedLine({ site }: { site: PromotionListSite }) {
  const { status, signedCount, signatureCount, waitingDays } = site.status
  if (status !== 'waiting') return null
  const parts = [
    signatureCount > 0 ? signedText(signedCount, signatureCount, 'waiting') : null,
    waitingDays === null ? null : waitingText(waitingDays),
  ].filter(Boolean)
  return <div className="text-xs text-muted-foreground">{parts.join(' · ')}</div>
}

function StatusCell({ site }: { site: PromotionListSite }) {
  return (
    <div className="flex flex-col items-start gap-1">
      <SiteStatusChip status={site.status.status} />
      <SignedLine site={site} />
      {site.status.notChecked && <StatusChip tone="neutral">Not checked</StatusChip>}
      {site.status.waived && <StatusChip tone="neutral">Changes waved off</StatusChip>}
    </div>
  )
}

function OrderCell({ site }: { site: PromotionListSite }) {
  const { newest, countsToday } = site.status
  if (!newest) return <div>{site.readiness.length > 0 ? `${count(site.readiness.length, 'thing')} to check` : '—'}</div>
  const dated = (order: { number: string | null; orderDate: string }) => <>{orderName(order)}, <PhtDate ymd={order.orderDate} /></>
  if (countsToday?.id === newest.id) {
    return <div>{site.status.status === 'outdated' ? 'Last signed: ' : ''}{dated(newest)}</div>
  }
  return (
    <div>
      <div>{dated(newest)}{newest.state === 'waiting' && !countsToday ? ' · never signed' : ''}</div>
      {countsToday && <div className="text-xs text-muted-foreground">Last signed: {dated(countsToday)}</div>}
    </div>
  )
}

function ChangeCell({ site }: { site: PromotionListSite }) {
  const { status, changes, newest } = site.status
  if (!newest) return <span>—</span>
  if (changes.length === 0) return <span>Nothing</span>
  return (
    <div>
      {status === 'outdated' && newest.state === 'waiting' && <div className="text-xs text-muted-foreground">Changed before it was signed:</div>}
      <ul>
        {changes.slice(0, 3).map((c, i) => <li key={i}>{changeText(c)}</li>)}
      </ul>
      {changes.length > 3 && <div className="text-xs text-muted-foreground">and {changes.length - 3} more</div>}
    </div>
  )
}

function rowAction(site: PromotionListSite, canEdit: boolean): { label: string; href: string } {
  const { status, newest } = site.status
  if (canEdit && status === 'none') return { label: 'Make order', href: promotionOrderPaths.site(site.id) }
  if (canEdit && status === 'outdated') return { label: 'Make new order', href: promotionOrderPaths.site(site.id) }
  if (canEdit && status === 'waiting' && newest) return { label: 'Upload signed copy', href: promotionOrderPaths.order(newest.id) }
  return { label: 'Open', href: newest ? promotionOrderPaths.order(newest.id) : promotionOrderPaths.site(site.id) }
}

function RowAction({ site, canEdit }: { site: PromotionListSite; canEdit: boolean }) {
  const { label, href } = rowAction(site, canEdit)
  return (
    <Link href={href} aria-label={`${label}: ${site.name}`}
      className={cn(buttonVariants({ variant: 'outline' }), TAP_ALWAYS, 'inline-flex items-center')}>
      {label}
    </Link>
  )
}

function RowMenu({ site, canEdit, onWaive }: { site: PromotionListSite; canEdit: boolean; onWaive: (site: PromotionListSite) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" className={TAP_ICON_ALWAYS} aria-label={`More actions: ${site.name}`}>
          <MoreHorizontal aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem asChild className={TAP_MD}>
          {/* tap-ok: the menu item around it has the size */}
          <Link href={promotionOrderPaths.site(site.id)}>Open the history</Link>
        </DropdownMenuItem>
        {canEdit && site.status.status === 'outdated' && site.status.newest && (
          <DropdownMenuItem className={TAP_MD} onSelect={() => onWaive(site)}>No new order needed</DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
