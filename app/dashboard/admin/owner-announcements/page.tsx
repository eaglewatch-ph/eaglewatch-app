// Owner Announcement history viewer.
//
// Read-only timeline of every owner announcement ever posted (active +
// inactive). Super_admin only — others see an access-denied screen
// rather than a redirect so they know why they can't see it.
//
// Data source: `owner_announcements`. The created_by column has no FK
// to profiles (just to auth.users(id)), so we resolve names via a
// secondary `profiles.in()` lookup — same pattern as dtr-confirmations.
//
// The active pill turns green when active=true; otherwise gray. Each row
// also exposes a "Mark inactive" button (super_admin only; RLS gates
// the underlying server action regardless).

import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { getAdminContext } from '@/lib/auth'
import { formatPhtRelative } from '@/lib/datetime/pht'
import DeactivateButton from './DeactivateButton'
import { cn } from '@/lib/utils'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { getRequestNow } from '@/lib/datetime/request-now'
import { profileName } from '@/lib/profiles/profile-names'

export const metadata = { title: 'Owner Announcements' }


export const dynamic = 'force-dynamic'

const PAGE_LIMIT = 200

type RawRow = {
  id: string
  message: string
  active: boolean
  created_at: string
  created_by: string | null
}

type Row = RawRow & {
  posted_by_label: string
}

export default async function OwnerAnnouncementsPage() {
  // Gate strictly to super_admin. requireAdmin would let any admin in;
  // getAdminContext returns the super-admin bit alongside the userId,
  // and we render an access-denied UI for non-super_admin admins (and
  // throw the same redirect for unauthenticated users that getAdminContext
  // handles internally).
  let ctx
  try {
    ctx = await getAdminContext()
  } catch {
    return <AccessDenied reason="You must be signed in as an admin to view this page." />
  }
  if (!ctx.isSuperAdmin) {
    return (
      <AccessDenied reason="Only the super_admin can view the Owner Announcement history. Talk to the Owner if you need access." />
    )
  }

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('owner_announcements')
    .select('id, message, active, created_at, created_by')
    .order('created_at', { ascending: false })
    .limit(PAGE_LIMIT)

  if (error) {
    return (
      <div className={cn(DOCUMENT_PAGE, 'py-6')}>
        <h1 className="text-2xl font-bold text-gray-900 mb-3">Owner Announcement History</h1>
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">
          Failed to load announcements: {error.message}
        </div>
      </div>
    )
  }

  const rawRows = (data ?? []) as RawRow[]

  // Resolve poster names via a single profiles lookup. created_by FKs to
  // auth.users(id) (not profiles), but profiles.id == auth.users.id by
  // convention in this codebase. PostgREST won't auto-embed without the
  // FK, hence the manual `.in()`.
  const creatorIds = Array.from(
    new Set(rawRows.map((r) => r.created_by).filter((v): v is string => !!v)),
  )
  const creatorById = new Map<string, { full_name: string | null; first_name: string | null; last_name: string | null }>()
  if (creatorIds.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: profs } = await (supabase as any)
      .from('profiles')
      .select('id, full_name, first_name, last_name')
      .in('id', creatorIds)
    for (const p of (profs ?? []) as Array<{ id: string; full_name: string | null; first_name: string | null; last_name: string | null }>) {
      creatorById.set(p.id, p)
    }
  }

  const nowSec = Math.floor(getRequestNow() / 1000)
  const rows: Row[] = rawRows.map((r) => {
    const c = r.created_by ? creatorById.get(r.created_by) : null
    return {
      ...r,
      posted_by_label: profileName(c) ?? '—',
    }
  })

  const truncated = rows.length === PAGE_LIMIT

  return (
    <div className={cn(DOCUMENT_PAGE, 'py-6 space-y-4')}>
      <header>
        <h1 className="text-2xl font-bold text-gray-900">Owner Announcement History</h1>
        <p className="text-sm text-gray-600 mt-1">
          Every owner broadcast, most recent first. The
          <code className="text-xs bg-gray-100 px-1 rounded mx-1">active</code>
          row drives the dashboard banner — only one is active at a time.
        </p>
      </header>

      {rows.length === 0 ? (
        <div className="rounded-lg border border-gray-200 bg-white p-6 text-center text-sm text-gray-500">
          No announcements have been posted yet. Use the Broadcast Announcement action on the dashboard Launchpad to create one.
        </div>
      ) : (
        <ul className="space-y-2">
          {rows.map((r) => {
            const tsSec = Math.floor(new Date(r.created_at).getTime() / 1000)
            const relative = formatPhtRelative(tsSec, nowSec)
            // Tooltip: absolute timestamp in PHT-friendly form. The raw
            // ISO is plenty unambiguous for an admin audit screen.
            const absolute = r.created_at.replace('T', ' ').slice(0, 19) + ' UTC'
            return (
              <li
                key={r.id}
                className="rounded-lg border border-gray-200 bg-white p-4 flex flex-col gap-2"
              >
                <div className="flex items-start gap-3">
                  <span
                    className={
                      'inline-flex shrink-0 items-center rounded px-2 py-0.5 text-xs font-medium ' +
                      (r.active
                        ? 'bg-green-100 text-green-800'
                        : 'bg-gray-100 text-gray-600')
                    }
                  >
                    {r.active ? 'Active' : 'Inactive'}
                  </span>
                  <p className="flex-1 text-sm text-gray-900 whitespace-pre-wrap break-words">
                    {r.message}
                  </p>
                </div>
                <div className="flex items-center justify-between gap-3 text-xs text-gray-500">
                  <span>
                    Posted by <span className="font-medium text-gray-700">{r.posted_by_label}</span>
                    <span className="mx-1">·</span>
                    <span title={absolute}>{relative}</span>
                  </span>
                  {r.active && (
                    // The DeactivateButton is the only client island on
                    // this page — it owns the form state + optimistic
                    // redirect after the server action returns. RLS does
                    // the real gating; the visible-only-on-active rule
                    // here is UX, not security.
                    <DeactivateButton id={r.id} />
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}

      {truncated && (
        <p className="text-xs text-gray-500">
          Showing the most recent {PAGE_LIMIT} announcements. Older entries
          remain in the database; reach out if you need them surfaced.
        </p>
      )}
    </div>
  )
}

function AccessDenied({ reason }: { reason: string }) {
  return (
    <div className={cn(DOCUMENT_PAGE, 'py-6')}>
      <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-5">
        <h1 className="text-lg font-semibold text-amber-900">Access denied</h1>
        <p className="mt-2 text-sm text-amber-800">{reason}</p>
        <p className="mt-3 text-xs text-amber-700">
          <Link href="/dashboard/admin" className={cn(TAP_MD, 'inline-flex items-center md:inline underline')}>Back to the Admin Dashboard</Link>
        </p>
      </div>
    </div>
  )
}
