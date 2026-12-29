// lib/post-proposals/dar-posts.ts — a site with DAR on keeps at least one active post. Client-safe twin of the database rule
// (20270317100000_dar_needs_active_post.sql): approving a request must not leave such a site with none, since nobody could file its DAR.
import { applyItemsToPosts } from './apply-preview'
import type { LivePost, ProposalItem } from './types'

export const DAR_ON_NO_POSTS_TEXT = 'DAR is on at this site, so it needs at least one active post. Keep or add a post, or turn DAR off at the site first.'
export const ENABLE_DAR_NO_POSTS_TEXT = "After this request the site would have no active posts, so DAR cannot be turned on. Untick the DAR box first."

/** The DAR tick box, on the review panel and the admin's Apply dialog. Off unless the admin ticks it. */
export const DAR_TICK_TEXT = "Also turn DAR on for this site. From today, payroll hours here come only from the DAR, and guards' sound-offs stop filling them."

/** Said after an approval from the queue, which never turns DAR on, when the site's DAR is off. */
export const DAR_NOT_TURNED_ON_TEXT = "DAR was not turned on. Do that on the site's DAR tab."

/** True when approving would be refused: no active post is left, and either DAR is on and this request removes the last one, or it is being switched on. */
export function leavesDarWithoutPosts({ live, items, darOn, enableDar }: { live: LivePost[]; items: ProposalItem[]; darOn: boolean; enableDar: boolean }): boolean {
  if (applyItemsToPosts(live, items).some(p => p.is_active)) return false
  return darOn ? live.some(p => p.is_active) : enableDar
}
