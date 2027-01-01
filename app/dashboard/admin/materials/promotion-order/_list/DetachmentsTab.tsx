// Loads the "Detachments" tab. A read that does not answer shows a retry text, never an empty list or "No commander".
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { LinkTabs } from '@/components/ui/link-tabs'
import { PageHeading } from '@/components/ui/page-heading'
import { loadPromotionList, type PromotionList } from '@/lib/promotion-order/list'
import { createClient } from '@/lib/supabase/server'
import DetachmentList, { type DetachmentListProps } from './DetachmentList'
import { PROMOTION_TABS } from './tabs'

export default async function DetachmentsTab({ today, ...props }: Omit<DetachmentListProps, 'list'> & { today: string }) {
  let list: PromotionList
  try {
    list = await loadPromotionList(await createClient(), today)
  } catch (error) {
    console.error('[promotion-order] the list was not loaded', { error })
    return (
      <div className="space-y-4">
        <PageHeading title="Promotion orders" />
        <LinkTabs label="Promotion order views" current="detachments" items={PROMOTION_TABS} />
        <LoadFailedAlert what="the promotion orders" />
      </div>
    )
  }
  return <DetachmentList list={list} {...props} />
}
