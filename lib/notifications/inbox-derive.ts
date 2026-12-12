export type InboxRow = {
  id: string; source: 'admin' | 'personal' | 'supervisor'; status: 'unread' | 'acknowledged' | null;
  action_required: boolean; read_by_me: boolean; archived: boolean; pending: boolean
}
export type InboxTab = 'action' | 'all' | 'archived'

export function inTab(r: InboxRow, tab: InboxTab): boolean {
  if (tab === 'archived') return r.archived
  if (r.archived) return false
  if (tab === 'all') return true
  return r.action_required && r.pending   // 'action'
}
export function badgeEligible(r: InboxRow): boolean {
  return !r.read_by_me && r.pending && !r.archived
}
