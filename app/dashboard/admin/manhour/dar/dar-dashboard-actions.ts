// app/dashboard/admin/manhour/dar/dar-dashboard-actions.ts
'use server';

import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { requireAdmin } from '@/lib/auth';
import { requireSectionEdit, requireSectionView } from '@/lib/admin-rbac/require';
import { notifyAdmins } from '@/lib/notifications/admin-notify';
import { notifySupervisors } from '@/lib/notifications/supervisor-notify';
import { factsToPayload } from '@/lib/notifications/facts';
import { coverageSnapshot } from '@/lib/notifications/coverage-snapshot';
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log';
import { isUuid } from '@/lib/uuid';

export type AuditCategory = 'dar' | 'soundoff' | 'movement' | 'request' | 'idof' | 'deviation' | 'other';

export type AuditEntry = {
  id: string;
  action: string;
  actor_name: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
  category: AuditCategory;
};

function categoryOf(action: string): AuditCategory {
  if (action.startsWith('dar.')) return 'dar';
  if (action.startsWith('soundoff.')) return 'soundoff';
  if (action.startsWith('movement.')) return 'movement';
  if (action.startsWith('request.')) return 'request';
  if (action.startsWith('idof.')) return 'idof';
  if (action.startsWith('deviation.')) return 'deviation';
  return 'other';
}

export async function loadDarAuditEntries(
  detachmentId: string,
  date: string,
  includeRelated: boolean = false,
): Promise<{ entries: AuditEntry[] } | { error: string }> {
  try {
    await requireAdmin();
    const view = await requireSectionView('manhour');
    if (!view.ok) return { error: view.error };

    // Defense in depth — page already validates these, but the server action
    // is independently callable.
    if (!isUuid(detachmentId)) return { error: 'Invalid detachment id' };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: 'Invalid date' };

    // audit_log RLS policy does EXISTS (SELECT 1 FROM auth.users ...), which
    // requires the calling role to have SELECT on auth.users — the
    // authenticated role doesn't, so the user client fails with
    // "permission denied for table users" before ever reaching audit rows.
    // We use the admin client (already requireAdmin()-gated above) to bypass
    // RLS for both the audit_log query and the actor name lookup below.
    const supabase = createAdminClient();

    // Two queries + union — the original .or('metadata->>work_date.eq.X')
    // approach is invalid PostgREST syntax and would match unrelated detachments.
    //
    // Q1: action LIKE 'dar.%' AND resource_id = detachmentId
    //     (covers events whose primary resource is the detachment itself,
    //     e.g. dar.submit + dar.amend + dar.enrollment_changed)
    // Q2: action LIKE 'dar.%' AND metadata @> {detachment_id, work_date}
    //     (covers events whose primary resource is something else like a
    //     coverage row id, but metadata pins the detachment+date)
    // De-dupe by id when unioning.

    // audit_log.actor_id references auth.users(id), not profiles(id) — so
    // PostgREST can't embed profiles via FK. We pull actor_id only and
    // resolve names in a second batched query below.
    const COMMON_SELECT = 'id, action, actor_id, metadata, created_at';

    // PR 3 Task 21: "Show related events" toggle expands the DAR-only filter
    // to include the cross-section families that touch the same (det, date)
    // tuple. Capped at 500 rows (vs 200 for DAR-only) to bound worst case.
    const FAMILIES = includeRelated
      ? ['dar.%', 'soundoff.%', 'movement.%', 'request.%', 'idof.%', 'deviation.%']
      : ['dar.%'];
    const cap = includeRelated ? 500 : 200;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fetches: Promise<any>[] = [];
    for (const pattern of FAMILIES) {
      fetches.push(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any).from('audit_log')
          .select(COMMON_SELECT)
          .like('action', pattern)
          .eq('resource_id', detachmentId)
          .order('created_at', { ascending: false })
          .limit(cap),
      );
      fetches.push(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any).from('audit_log')
          .select(COMMON_SELECT)
          .like('action', pattern)
          .contains('metadata', { detachment_id: detachmentId, work_date: date })
          .order('created_at', { ascending: false })
          .limit(cap),
      );
    }

    const results = await Promise.all(fetches);
    for (const r of results) {
      if (r.error) return { error: r.error.message };
    }

    const seen = new Set<string>();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const collected: any[] = [];
    for (const result of results) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const r of (result.data ?? []) as any[]) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        collected.push(r);
      }
    }

    // Resolve actor display names in one batched query. Profiles RLS scopes
    // reads to own profile only — the admin client (assigned to `supabase`
    // above) bypasses RLS for the cross-user lookup.
    const actorIds = Array.from(new Set(collected.map(r => r.actor_id).filter(Boolean) as string[]));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: profileRows } = actorIds.length
      ? await (supabase as any).from('profiles').select('id, email').in('id', actorIds)
      : { data: [] };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const nameByActor = new Map<string, string>(
      ((profileRows ?? []) as { id: string; email: string }[]).map(p => [p.id, p.email]),
    );

    const merged: AuditEntry[] = [];
    for (const r of collected) {
      merged.push({
        id: r.id,
        action: r.action,
        actor_name: r.actor_id ? (nameByActor.get(r.actor_id) ?? null) : null,
        metadata: r.metadata,
        created_at: r.created_at,
        category: categoryOf(r.action),
      });
    }
    merged.sort((a, b) => b.created_at.localeCompare(a.created_at));
    return { entries: merged.slice(0, cap) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: e?.message ?? 'Failed to load audit entries' };
  }
}

export async function bulkSendDcReminder(
  detachmentIds: string[],
  workDate: string,
): Promise<{ ok: true; count: number } | { error: string }> {
  try {
    // requireAdmin() is the role-check; requireSectionEdit is the CLASSIFICATION
    // axis on top of it. Neither is sufficient alone — requireSectionEdit returns
    // { ok: true } for every non-admin, and requireAdmin() admits an admin whose
    // classification is read-only here. Key is 'manhour' — every caller of this
    // file sits under /dashboard/admin/manhour/dar.
    await requireAdmin();
    const gate = await requireSectionEdit('manhour');
    if (!gate.ok) return { error: gate.error };
    if (detachmentIds.length === 0) return { error: 'No detachments selected' };
    if (detachmentIds.length > 100) return { error: 'Too many detachments selected (max 100)' };

    const supabase = await createClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: dets } = await (supabase as any)
      .from('detachments')
      .select('id, name')
      .in('id', detachmentIds);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const d of ((dets ?? []) as any[])) {
      await notifySupervisors({
        allFailed: 'queue',
        type: 'dar.dc_reminder',
        priority: 'high',
        detachmentId: d.id,
        title: `Reminder: file DAR for ${workDate}`,
        body: `Admin asks you to file the DAR for ${d.name} on ${workDate}.`,
        payload: { work_date: workDate },
      });
      await notifyAdmins({
        allFailed: 'queue',
        type: 'dar.dc_reminder',
        priority: 'low',
        detachmentId: d.id,
        resourceType: 'detachments',
        resourceId: d.id,
        title: `[audit] DC reminder sent · ${d.name} · ${workDate}`,
        body: `An admin sent a DC reminder.`,
        payload: { work_date: workDate, audit: true },
      });
    }

    void logAuditEvent({
      action: AUDIT_ACTIONS.dar.dc_reminder,
      resourceType: 'detachments',
      resourceId: detachmentIds[0],
      metadata: { count: detachmentIds.length, work_date: workDate, detachment_ids: detachmentIds },
    }).catch(() => {});

    return { ok: true, count: (dets ?? []).length };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: e?.message ?? 'Failed to send reminders' };
  }
}

export async function bulkRequestIdofReview(
  detachmentIds: string[],
  workDate: string,
): Promise<{ ok: true; count: number } | { error: string }> {
  try {
    // See bulkSendDcReminder for why this pairing and this section key.
    await requireAdmin();
    const gate = await requireSectionEdit('manhour');
    if (!gate.ok) return { error: gate.error };
    if (detachmentIds.length === 0) return { error: 'No detachments selected' };
    if (detachmentIds.length > 100) return { error: 'Too many selected (max 100)' };

    const supabase = await createClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: dets } = await (supabase as any)
      .from('detachments')
      .select('id, name')
      .in('id', detachmentIds);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const d of ((dets ?? []) as any[])) {
      const bCov = await coverageSnapshot(d.id, workDate);
      await notifyAdmins({
        allFailed: 'queue',
        type: 'dar.idof_review_requested',
        priority: 'critical',
        detachmentId: d.id,
        resourceType: 'detachments',
        resourceId: d.id,
        title: `IDOF review requested · ${d.name} · ${workDate}`,
        body: `Bulk request: please review IDOF for ${d.name} for ${workDate}.`,
        payload: { work_date: workDate, bulk: true, ...factsToPayload({ detachmentId: d.id, detachmentName: d.name, coverage: bCov ?? undefined }) },
      });
      void logAuditEvent({
        action: AUDIT_ACTIONS.dar.idof_review_requested,
        resourceType: 'detachments',
        resourceId: d.id,
        metadata: { work_date: workDate, bulk: true },
      }).catch(() => {});
    }

    return { ok: true, count: (dets ?? []).length };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: e?.message ?? 'Failed to request reviews' };
  }
}
