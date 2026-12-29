// lib/post-proposals/dar-posts.ts — a site with DAR on keeps at least one active post. Client-safe twin of the database rule
// (20270317100000_dar_needs_active_post.sql): approving a request must not leave such a site with none, since nobody could file its DAR.
import { applyItemsToPosts } from './apply-preview'
import type { LivePost, ProposalItem } from './types'

export const DAR_ON_NO_POSTS_TEXT = 'DAR is on at this site, so it needs at least one active post. Keep or add a post, or turn DAR off at the site first.'
export const ENABLE_DAR_NO_POSTS_TEXT = "After this request the site would have no active posts, so DAR cannot be turned on. Untick 'Enable DAR' first."

/** True when approving would be refused: no active post is left, and either DAR is on and this request removes the last one, or it is being switched on. */
export function leavesDarWithoutPosts({ live, items, darOn, enableDar }: { live: LivePost[]; items: ProposalItem[]; darOn: boolean; enableDar: boolean }): boolean {
  if (applyItemsToPosts(live, items).some(p => p.is_active)) return false
  return darOn ? live.some(p => p.is_active) : enableDar
}
