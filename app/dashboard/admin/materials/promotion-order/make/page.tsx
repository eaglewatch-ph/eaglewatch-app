import Link from 'next/link'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { canEditSection } from '@/lib/admin-rbac/access'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { requirePromotionOrderView } from '@/lib/promotion-order/access'
import { promotionOrderPaths } from '@/lib/promotion-order/paths'
import { loadBatch } from '@/lib/promotion-order/records'
import { createClient } from '@/lib/supabase/server'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { isUuid } from '@/lib/uuid'
import { loadPickSites, type LeftOut } from '../_save/load-sites'
import MakeOrders from './MakeOrders'
import PickDetachment from './PickDetachment'
import { proposeGroups } from './propose'
import SavedOrders from './SavedOrders'

export const metadata = { title: 'Make promotion orders' }

const PAGE = cn(DOCUMENT_PAGE, 'space-y-4 py-4 sm:py-6')

const WHY: Record<LeftOut['why'], string> = {
  unknown: 'One of the chosen detachments was not found. It is left out.',
  closed: 'is closed, so it is left out.',
  nobody: 'has nobody who goes on an order, so it is left out.',
}

const backToList = (
  <Link href={promotionOrderPaths.list} className={cn(TAP_MD, 'inline-flex items-center text-sm text-link underline')}>Back to the list</Link>
)

/** A read that does not answer shows a retry text, never an empty page. */
async function read<T>(load: () => Promise<T>): Promise<{ data: T } | null> {
  try {
    return { data: await load() }
  } catch (error) {
    if ((error as { digest?: string }).digest?.startsWith('NEXT_')) throw error
    console.error('[promotion-order] make page not loaded', { error })
    return null
  }
}

export default async function Page({ searchParams }: { searchParams: Promise<{ sites?: string; saved?: string }> }) {
  const access = await requirePromotionOrderView()
  const { sites, saved } = await searchParams
  const notLoaded = <div className={PAGE}><LoadFailedAlert what="the orders" /></div>

  // The saved state is read from the database, so a reload never offers to save the same orders again.
  if (saved !== undefined) {
    const batch = await read(async () => (isUuid(saved) ? loadBatch(await createClient(), saved) : []))
    return batch ? <div className={PAGE}><SavedOrders requestKey={saved} orders={batch.data} /></div> : notLoaded
  }

  if (!canEditSection(access, 'materials')) {
    return (
      <div className={PAGE}>
        <PageHeading title="Make orders" />
        <p className="text-sm">You can see promotion orders, but you cannot make them.</p>
        {backToList}
      </div>
    )
  }

  const today = getRequestTodayPHT()
  const ids = String(sites ?? '').split(',').filter(Boolean)
  const picked = await read(async () => (ids.length > 0 ? loadPickSites(await createClient(), ids, today) : null))
  if (!picked) return notLoaded
  const data = picked.data
  const ticked = data ? data.sites.filter((s) => data.ticked.includes(s.id)) : []

  return (
    <div className={PAGE}>
      {data?.leftOut.map((left) => (
        <p key={left.id} role="status" className="break-words text-sm text-warning-fg">
          {left.why === 'unknown' ? WHY.unknown : `${left.name} ${WHY[left.why]}`}
        </p>
      ))}
      {data && ticked.length > 0 ? (
        <MakeOrders key={ids.join()} sites={data.sites} proposed={proposeGroups(ticked)} commander={data.commander} today={today} stamp={data.stamp} />
      ) : (
        <>
          <PageHeading title="Make orders" />
          <p className="text-sm">Pick a detachment here, or tick several on the list.</p>
          <PickDetachment />
          {backToList}
        </>
      )}
    </div>
  )
}
