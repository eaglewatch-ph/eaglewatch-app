import { requireAdmin } from '@/lib/auth';
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access';
import ShiftTimesEditor from '../ShiftTimesEditor'
import { redirect } from 'next/navigation';
import { IdofMismatchWidget } from '@/components/admin/IdofMismatchWidget';
import { PoolEditor } from './PoolEditor';
import { PoolPreview } from './PoolPreview'
import { PendingChangesPanel } from './PendingChangesPanel'
import { ProposalEditor } from '@/components/post-proposals/ProposalEditor'
import { loadEditorContext, readOpenProposal, readLatestRejected } from '@/lib/post-proposals/read'
import { cn } from '@/lib/utils'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width';
import { TAP_MD } from '@/lib/ui/tap-target'
import { detachmentNameForTitle } from '@/lib/page-titles'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const name = await detachmentNameForTitle(id)
  return { title: name ? `Posts — ${name}` : 'Detachment Posts' }
}


export const dynamic = 'force-dynamic';

export default async function DetachmentPostsPage({
  params,
}: { params: Promise<{ id: string }> }) {
  await requireAdmin();
  const { id } = await params;
  const access = await getAdminAccess();

  let editorContext: Awaited<ReturnType<typeof loadEditorContext>>
  let openRead: Awaited<ReturnType<typeof readOpenProposal>>
  let rejectedRead: Awaited<ReturnType<typeof readLatestRejected>>
  try {
    [editorContext, openRead, rejectedRead] = await Promise.all([
      loadEditorContext(id),
      readOpenProposal(id),
      readLatestRejected(id),
    ]);
  } catch (err) {
    // loadEditorContext throws "... detachment <id> not found" for a bad id
    // (redirect, matching the old page's `if (!detachment) redirect(...)`)
    // and a different message for a genuinely broken read (let it surface).
    if (err instanceof Error && err.message.includes(`detachment ${id} not found`)) {
      redirect('/dashboard/admin/clients/detachments');
    }
    throw err;
  }

  const { live, idofs, areas, dutyWindows, detachmentName } = editorContext;
  const openProposal = openRead.proposal;

  return (
    <div className={cn(DOCUMENT_PAGE, 'py-6 space-y-4')}>
      <BreadcrumbName value={id} label={detachmentName} />
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">DAR Post Pool — {detachmentName}</h1>
          <p className="text-sm text-zinc-600">
            Manage the pool of named physical posts. DAR auto-fits to IDOF authorized
            counts per day. Posts in excess of IDOF still render but flag as over-IDOF.
          </p>
        </div>
        <a
          download
          href={`/dashboard/admin/clients/detachments/${id}/posts/export`}
          className={cn(TAP_MD, 'inline-flex items-center rounded-md border border-zinc-300 bg-white px-3 text-sm font-medium text-zinc-700 hover:bg-zinc-50')}
        >
          Export CSV
        </a>
      </header>

      {live.length > 50 && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          ⚠ This pool has {live.length} posts — a large pool. Use areas to group it for easier review.
        </div>
      )}

      <IdofMismatchWidget
        detachmentId={id}
        preloaded={{ live, idofs, openProposal: !!openProposal }}
      />

      <PendingChangesPanel
        detachmentId={id}
        live={live}
        idofs={idofs}
        areas={areas}
        todayStr={getRequestTodayPHT()}
        access={access}
      />

      <section id="site-shift-hours" className="scroll-mt-20">
        <ShiftTimesEditor
          detachmentId={id}
          detachmentName={detachmentName}
          dsStart={dutyWindows.duty_ds_start}
          dsEnd={dutyWindows.duty_ds_end}
          nsStart={dutyWindows.duty_ns_start}
          nsEnd={dutyWindows.duty_ns_end}
          canEdit={canEditSection(access, 'master-lists')}
          title="Site shift hours"
          description="Posts with no hours of their own use these. They also set when the DAR is late, the times filled in on the DAR, and the manhour calculations."
        />
      </section>

      <ProposalEditor
        live={live}
        idofs={idofs}
        areas={areas}
        dutyWindows={dutyWindows}
        proposal={openProposal}
        mode="admin"
        todayStr={getRequestTodayPHT()}
        detachmentId={id}
        detachmentName={detachmentName}
        latestRejected={rejectedRead.proposal}
        requestReadFailed={openRead.failed || rejectedRead.failed}
        currentUserId={access?.userId}
      />

      <details className="rounded-lg border border-zinc-200 bg-white">
        <summary className={cn(TAP_MD, 'cursor-pointer select-none px-3 py-2 text-sm font-medium text-zinc-700')}>
          Direct edit (bypasses approval — admin only)
        </summary>
        <div className="space-y-4 border-t border-zinc-100 p-3">
          <PoolPreview posts={live as any} idofs={idofs as any} />
          <PoolEditor detachmentId={id} posts={live as any} />
        </div>
      </details>
    </div>
  );
}
