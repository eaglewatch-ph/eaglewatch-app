import Link from 'next/link'
import { CardShell } from '@/components/dashboard/CardShell'
import { createAdminClient } from '@/lib/supabase/admin'
import { buildSaEndedStoreRows, loadEndedStores, loadManpowerListedIds, type SaEndedStoreRow } from '@/lib/detachments/auto-close'
import { readAutoCloseEnabled } from '@/lib/detachments/auto-close-settings'
import { getRequestNow } from '@/lib/datetime/request-now'
import { phtDateOf } from '@/lib/datetime/pht'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

const PREVIEW_LIMIT = 6
const CARD_KEY = 'sa-ended-manhours'
const TITLE = 'Manhours ended'
const SUBTITLE = 'stores past their last authorized day'

/**
 * The client's Manpower page, jumping to that store's row (id="store-<detachmentId>" on the desktop row, "-m" on the phone card).
 * Other clients: no link. `listed` says the Manpower pages would list this store today (the pages' own `hasLiveRequirement`, decided
 * server-side by `loadManpowerListedIds`): a store that nets to zero on every day of this week has no row to land on, so no link.
 */
function hrefClient(clientName: string | null | undefined): boolean {
  return clientName === 'McDonalds' || clientName === 'Planet Sports'
}

function storeHref(clientName: string | null | undefined, detachmentId: string, listed: boolean): string | null {
  if (!listed) return null
  if (clientName === 'McDonalds') return `/dashboard/reports/securityassistant/mcdonalds/manpower#store-${detachmentId}`
  if (clientName === 'Planet Sports') return `/dashboard/reports/securityassistant/planet-sports/manpower#store-${detachmentId}`
  return null
}

/**
 * SA-home card (read-only): stores in the SA's own scope whose authorized manhours have all ended and that are still marked active.
 * The holds behind the wording need data an SA session cannot read (status history, auto-closure rows, unrestricted movements,
 * requests and employees; RLS is not widened), so the server component reads with the service role and hands the card a sanitized
 * projection only ({id, name, lastEnd, text, linkable}: no names of people, no other stores, no hold keys). The scope is `ctx.detachmentIds`,
 * built by SaHomeView from the subject's own assignments (+ head scope) and already stripped of closed stores; the card takes no id
 * or param of its own. The admin client is imported HERE ONLY (guarded by a source test).
 */
export default async function EndedManhoursCard({ ctx }: { ctx: RoleHomeContext }) {
  let rows: SaEndedStoreRow[]
  let listedIds: Set<string>
  try {
    const admin = createAdminClient()
    const nowInstant = getRequestNow()
    const today = phtDateOf(new Date(nowInstant).toISOString())
    const [ended, setting] = await Promise.all([
      loadEndedStores(admin, today, { detachmentIds: ctx.detachmentIds }),
      readAutoCloseEnabled(admin),
    ])
    rows = buildSaEndedStoreRows(ended, setting, nowInstant)
    // One small read for the (at most PREVIEW_LIMIT) rows shown, only for stores of a client with a Manpower page. A failure here costs
    // the links, never the card.
    const linkCandidates = rows.slice(0, PREVIEW_LIMIT).map((r) => r.id).filter((id) => hrefClient(ctx.sa?.detachmentClients?.[id]))
    listedIds = await loadManpowerListedIds(admin, linkCandidates, today).catch(() => new Set<string>())
  } catch {
    return (
      <CardShell cardKey={CARD_KEY} title={TITLE} subtitle={SUBTITLE}>
        <p className="text-sm text-gray-400 py-1">Couldn&apos;t load this right now.</p>
      </CardShell>
    )
  }

  const count = rows.length
  const preview = rows.slice(0, PREVIEW_LIMIT).map((r) => ({ id: r.id, name: r.name, lastEnd: r.lastEnd, text: r.text, linkable: listedIds.has(r.id) }))

  return (
    <CardShell cardKey={CARD_KEY} title={TITLE} subtitle={SUBTITLE} heroNum={count} severity={count > 0 ? 'warn' : 'ok'}>
      {count === 0 ? (
        <p className="text-sm text-gray-400 py-1">None of your stores have run out of authorized manhours.</p>
      ) : (
        <div className="space-y-1.5 py-0.5">
          <ul className="space-y-1.5">
            {preview.map((r) => {
              const href = storeHref(ctx.sa?.detachmentClients?.[r.id], r.id, r.linkable)
              return (
                <li key={r.id} className="text-sm leading-tight">
                  {href ? (
                    <Link href={href} className={`inline-flex items-center ${TAP_ALWAYS} font-medium text-gray-900 hover:underline`}>{r.name}</Link>
                  ) : (
                    <span className="font-medium text-gray-900">{r.name}</span>
                  )}
                  <span className="block text-xs text-gray-500">{r.text}</span>
                </li>
              )
            })}
          </ul>
          {count > preview.length && <p className="text-xs text-gray-400">+{count - preview.length} more</p>}
          <p className="text-xs text-amber-700 pt-1">Heads-up only. Admins close stores.</p>
        </div>
      )}
    </CardShell>
  )
}
