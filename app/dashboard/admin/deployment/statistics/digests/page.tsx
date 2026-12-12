// app/dashboard/admin/deployment/statistics/digests/page.tsx
//
// Past digests (PR 5b, P18): the stored Monday emails, newest first, each openable in a sandboxed frame, plus "Preview next Monday's email"
// (read-only: built in memory from today's numbers, never stored, never sent). Admin tier only: the tables' RLS lets only admin tier read,
// and the classification gate is the section layout's. Everything is read through the request's cookie client.
// Before the migration the tables do not exist (P13): the page says so in plain words and logs nothing at error level.
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { createClient } from '@/lib/supabase/server'
import { buildDigestPreview } from '@/lib/deployment-stats/digest-preview'
import { formatDayMonth, formatDayRange } from '@/lib/deployment-stats/import-explain'
import {
  PAST_DIGESTS_HREF, formatCursor, loadPastDigests, mineScopes, parseCursor, previewScopes, resolvePreviewScope, scopeLabel,
} from '@/lib/deployment-stats/past-digests'
import { DigestEmailFrame } from '@/components/admin/deployment-stats/DigestEmailFrame'
import { DigestPreviewPicker } from '@/components/admin/deployment-stats/DigestPreviewPicker'
import { TriangleAlert } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { Panel } from '@/components/ui/panel'
import { PastDigestsList, SendDigestNowButton } from '@/components/admin/deployment-stats/PastDigestsList'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Past digests' }

const EMPTY_TEXT = 'Past digests appear here after the first Monday email.'
const PREVIEW_BANNER = "Preview: what next Monday's email would say with today's numbers. Not sent; the numbers will change."

type Params = { show?: string | string[]; before?: string | string[]; preview?: string | string[] }
const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v)

const Empty = ({ children }: { children: React.ReactNode }) => (
  <Panel>
    <EmptyState kind="nothing-yet" message={children} />
  </Panel>
)

export default async function Page({ searchParams }: { searchParams: Promise<Params> }) {
  const access = await requireAdminSection('deployment')
  // requireAdminSection also admits a classified non-admin; the stored emails are admin tier only (RLS would return no rows anyway).
  if (!access.isAdmin) return <Empty>Only admins can see past digests.</Empty>

  const params = await searchParams
  const today = getRequestTodayPHT()
  const sb = await createClient()

  const mine = mineScopes(access)
  const show = mine.length > 0 && first(params.show) !== 'all' ? 'mine' : 'all'
  const list = await loadPastDigests(sb, { scopes: show === 'mine' ? mine : null, before: parseCursor(first(params.before)) })

  // ── Preview (Task B): the scope is authorized HERE, on the server; a scope the viewer may not preview is ignored. ──
  const rawPreview = first(params.preview)
  const previewScope = resolvePreviewScope(rawPreview, access)
  let preview: Awaited<ReturnType<typeof buildDigestPreview>> | null = null
  let previewFailed = false
  if (previewScope) {
    try {
      preview = await buildDigestPreview({
        sb, scope: previewScope, today, appUrl: process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph',
      })
    } catch {
      console.error('[stats-digest] preview build failed')
      previewFailed = true
    }
  }
  const previewOptions = previewScopes(access).map((s) => ({ value: s, label: scopeLabel(s) }))

  const olderHref =
    'rows' in list && list.next
      ? `${PAST_DIGESTS_HREF}?${new URLSearchParams({ ...(show === 'all' && mine.length > 0 ? { show: 'all' } : {}), before: formatCursor(list.next) })}`
      : null

  return (
    <div className="space-y-6">
      <Panel title="Past digests">
        <p className="mb-3 text-sm text-muted-foreground">The weekly Deployment statistics emails exactly as they were prepared.</p>
        {/* The same people the action admits (it re-checks): a super admin or a manager with a department. Shown even before any digest exists. */}
        {mine.length > 0 && <SendDigestNowButton />}
      </Panel>

      {previewOptions.length > 0 && (
        <Panel title="Preview next Monday's email">
          <div className="space-y-3">
          <DigestPreviewPicker options={previewOptions} value={previewScope ?? ''} />
          {rawPreview && !previewScope && (
            <p className="text-sm text-muted-foreground">That preview is not available to you.</p>
          )}
          {previewFailed && (
            <Alert role="status" className="flex items-center gap-3 border-warning-border bg-warning-surface text-warning-fg-strong">
              <TriangleAlert aria-hidden="true" />
              <AlertDescription className="min-w-0 flex-1 break-words text-warning-fg-strong">
                The preview could not be built. Try again in a moment.
              </AlertDescription>
            </Alert>
          )}
          {preview && (
            <div className="space-y-2" data-testid="digest-preview">
              <p className="rounded-md border border-warning-border bg-warning-surface px-3 py-2 text-sm text-warning-fg-strong">{PREVIEW_BANNER}</p>
              <p className="text-sm text-muted-foreground">
                {scopeLabel(previewScope!)} · covers {formatDayRange(preview.week.weekStart, preview.week.weekEnd)} · would be sent Monday{' '}
                {formatDayMonth(preview.sendMonday)}
              </p>
              <DigestEmailFrame html={preview.digest.html} title={`Preview of next Monday's email (${scopeLabel(previewScope!)})`} />
            </div>
          )}
          </div>
        </Panel>
      )}

      {'missing' in list ? (
        <Empty>{EMPTY_TEXT}</Empty>
      ) : 'error' in list ? (
        <LoadFailedAlert what="the past digests" />
      ) : list.rows.length === 0 && show === 'all' && !parseCursor(first(params.before)) ? (
        <Empty>{EMPTY_TEXT}</Empty>
      ) : (
        <PastDigestsList rows={list.rows} show={show} hasMine={mine.length > 0} olderHref={olderHref} />
      )}
    </div>
  )
}
