// "N cases need a 7th-day duty reason" on the home pages, one link per client to that client's To do. A server component: wrap it in
// <Suspense fallback={null}>. Role and section are judged before anything is read; a failed read says so and shows no number, never a zero.
import Link from 'next/link'
import { Panel } from '@/components/ui/panel'
import { canEditSection, canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { findEmployeeIdForUserRead, getAuthUser } from '@/lib/auth'
import { isAdminRole } from '@/lib/roles'
import { loadReasonsToFile } from '@/lib/seven-day/reasons-to-file'
import type { SevenDayClientKind } from '@/lib/seven-day/types'
import { createClient } from '@/lib/supabase/server'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { CLIENT_LABELS } from './helpers'

/** Whose reasons are counted: `saId` null = the viewer's own sites. */
type Whose = { saId: string | null } | 'unread' | null

/** An admin-tier viewer is judged by the admin row (view and edit), then counts the SA shown, else themselves when they are one. */
async function whoseWork(roles: readonly string[], shownSaId: string | null): Promise<Whose> {
  if (!isAdminRole(roles)) return roles.includes('sa') ? { saId: null } : null
  const access = await getAdminAccess()
  if (access?.profileReadFailed) return 'unread'
  if (!canViewSection(access, 'reports-sa') || !canEditSection(access, 'reports-sa')) return null
  if (shownSaId) return { saId: shownSaId }
  if (!roles.includes('sa')) return null
  const user = await getAuthUser()
  if (!user) return null
  const own = await findEmployeeIdForUserRead(await createClient(), user.id)
  if (own.readFailed) return 'unread'
  return own.employeeId ? { saId: own.employeeId } : null
}

const pageHref = (client: SevenDayClientKind, saId: string | null) =>
  `/dashboard/reports/securityassistant/${client}/seven-day-duty${saId ? `?sa=${saId}` : ''}`
const LINK = cn(TAP_ALWAYS, 'block text-sm text-link hover:underline')
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

export async function ReasonsToFile({ roles, saId = null, client = null }: {
  roles: readonly string[]
  /** The SA whose home is shown (admin-tier viewers only). */
  saId?: string | null
  /** Narrows to one client. */
  client?: SevenDayClientKind | null
}) {
  const who = await whoseWork(roles, saId)
  if (!who) return null
  const read = who === 'unread' ? null : await loadReasonsToFile(who.saId)
  const linkSa = who === 'unread' ? saId : who.saId

  if (!read || 'error' in read) {
    const clients: SevenDayClientKind[] = client ? [client] : ['mcdonalds', 'planet-sports']
    return (
      <Panel as="div">
        <p className="text-sm">The 7th-day duty reasons could not be counted.</p>
        <div className="flex flex-wrap gap-x-4 gap-y-2">
          {clients.map((c) => <Link key={c} href={pageHref(c, linkSa)} className={LINK}>Open {CLIENT_LABELS[c]}</Link>)}
        </div>
      </Panel>
    )
  }

  const waiting = read.data.filter((r) => !client || r.client === client)
  if (waiting.length === 0) return null
  return (
    <Panel as="div" className="space-y-2">
      {waiting.map((r) => (
        <Link key={r.client} href={pageHref(r.client, linkSa)} className={LINK}>
          <span className="block font-medium">{count(r.cases, 'case')} {r.cases === 1 ? 'needs' : 'need'} a 7th-day duty reason</span>
          <span className="block text-xs text-muted-foreground">{count(r.days, 'day')}, {CLIENT_LABELS[r.client]}</span>
        </Link>
      ))}
    </Panel>
  )
}
