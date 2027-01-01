// Materials > Promotion Order: the detachments that need an order, and every saved order. Only the open tab is loaded.
import Link from 'next/link'
import { buttonVariants } from '@/components/ui/button'
import { LinkTabs } from '@/components/ui/link-tabs'
import { PageHeading } from '@/components/ui/page-heading'
import { canEditSection, canEditSettings, canViewSection } from '@/lib/admin-rbac/access'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { requirePromotionOrderView } from '@/lib/promotion-order/access'
import { promotionOrderPaths } from '@/lib/promotion-order/paths'
import { loadOrdersPage } from '@/lib/promotion-order/records'
import type { OrderState } from '@/lib/promotion-order/types'
import { createClient } from '@/lib/supabase/server'
import { buildHrefWithParams } from '@/lib/ui/build-href'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import AllOrders from './_list/AllOrders'
import DetachmentsTab from './_list/DetachmentsTab'
import { ORDER_SECTIONS, type AllOrdersRow } from './_list/order-sections'
import { PROMOTION_TABS } from './_list/tabs'

export const metadata = { title: 'Promotion Order' }
export const dynamic = 'force-dynamic'

const PER_PAGE_OPTIONS = [5, 10, 25, 50, 100]
const STATES: OrderState[] = ['waiting', 'signed', 'cancelled']

type SearchParams = {
  tab?: string
  q?: string
  state?: string
  from?: string
  to?: string
  per_page?: string
  waiting_page?: string
  signed_page?: string
  cancelled_page?: string
}

const dateOf = (v: string | undefined) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '')

export default async function PromotionOrderPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const access = await requirePromotionOrderView()
  const canEdit = canEditSection(access, 'materials')
  const showSignatories = canEditSettings(access)
  const sp = await searchParams
  const frame = cn(WIDE_PAGE, 'space-y-4 py-4 md:py-6')

  if (sp.tab !== 'orders') {
    return (
      <div className={frame}>
        <DetachmentsTab today={getRequestTodayPHT()} canEdit={canEdit} showSignatories={showSignatories}
          canFillDates={canViewSection(access, 'human-resources')} />
      </div>
    )
  }

  const supabase = await createClient()
  const q = (sp.q ?? '').trim()
  const state = STATES.find((s) => s === sp.state) ?? null
  const from = dateOf(sp.from)
  const to = dateOf(sp.to)
  const perPage = PER_PAGE_OPTIONS.find((n) => String(n) === sp.per_page) ?? 25
  const kept = {
    tab: 'orders',
    ...(q ? { q } : {}), ...(state ? { state } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}),
    ...(perPage !== 25 ? { per_page: String(perPage) } : {}),
  }
  const pages: Record<OrderState, string | undefined> = { waiting: sp.waiting_page, signed: sp.signed_page, cancelled: sp.cancelled_page }

  const sections = await Promise.all(ORDER_SECTIONS.filter((t) => !state || t.id === state).map(async (taxonomy) => {
    const page = Math.max(1, parseInt(pages[taxonomy.id] ?? '1', 10) || 1)
    const base = { taxonomy, page, perPage, prevHref: null as string | null, nextHref: null as string | null }
    try {
      const { orders, total } = await loadOrdersPage(supabase, { status: taxonomy.id, search: q, from, to, page, pageSize: perPage })
      const rows: AllOrdersRow[] = orders.map((o) => ({
        id: o.id, number: o.number, orderDate: o.orderDate, state: o.state, sites: o.sites.map((s) => s.name),
        signed: o.signatures.filter((g) => g.signedOn).length, signatures: o.signatures.length,
      }))
      const pageHref = (n: number) => buildHrefWithParams(promotionOrderPaths.list, kept, { [`${taxonomy.id}_page`]: String(n) })
      return {
        ...base, rows, totalRows: total,
        prevHref: page > 1 ? pageHref(page - 1) : null,
        nextHref: page * perPage < total ? pageHref(page + 1) : null,
      }
    } catch (error) {
      console.error('[promotion-order] a list of orders was not loaded', { error })
      return { ...base, rows: [] as AllOrdersRow[], totalRows: 0, loadFailed: true }
    }
  }))

  return (
    <div className={frame}>
      <PageHeading
        title="Promotion orders"
        secondary={showSignatories ? (
          <Link href={promotionOrderPaths.signatories} className={cn(buttonVariants({ variant: 'outline' }), TAP_MD, 'inline-flex items-center')}>Signatories</Link>
        ) : undefined}
      />
      <LinkTabs label="Promotion order views" current="orders" items={PROMOTION_TABS} />
      <AllOrders sections={sections} q={q} state={state} from={from} to={to} />
    </div>
  )
}
