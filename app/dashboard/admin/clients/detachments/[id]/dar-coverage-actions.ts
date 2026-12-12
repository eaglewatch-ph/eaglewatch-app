'use server';

import { createClient } from '@/lib/supabase/server';
import { requireAdmin } from '@/lib/auth';
import { requireSectionEdit } from '@/lib/admin-rbac/require';
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log';
import { revalidatePath } from 'next/cache';
import { coverageWindowCapError } from '@/lib/dar-coverage-cap';

// requireAdmin proves the admin role; requireSectionEdit('clients') adds the
// clients classification axis (a read-only-clients admin must not mutate).
export async function grantCoverage(input: {
  detachmentId: string;
  coveringEmployeeId: string;
  from: string;
  until: string;
  reason: string | null;
}): Promise<{ ok: true; id: string } | { error: string }> {
  // Admin-only, matching grantCoverageBulk below. This check was missing: the
  // action took a detachmentId straight from the client behind nothing but
  // "is signed in", so any authenticated account could grant itself (or anyone)
  // DAR coverage over any detachment. The page is view-gated, but a server
  // action is its own entry point. Note grantCoverageBulk's comment claims the
  // single-grant path has a "per-detachment supervisor scope" to bypass — it
  // never did; requireAdmin() here is what makes that claim true.
  await requireAdmin();
  const gate = await requireSectionEdit('clients');
  if (!gate.ok) return { error: gate.error };
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: 'Not authenticated' };
  const capError = coverageWindowCapError(input.from, input.until);
  if (capError) return { error: capError };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('dar_supervisor_coverage')
    .insert({
      detachment_id:         input.detachmentId,
      covering_employee_id:  input.coveringEmployeeId,
      covering_from:         input.from,
      covering_until:        input.until,
      reason:                input.reason,
      granted_by_user_id:    user.id,
    })
    .select('id')
    .single();

  if (error) return { error: error.message };

  void logAuditEvent({
    action: AUDIT_ACTIONS.dar.coverage_granted,
    resourceType: 'dar_supervisor_coverage',
    resourceId: data.id,
    metadata: input,
  }).catch(() => {});

  revalidatePath(`/dashboard/admin/clients/detachments/${input.detachmentId}`);
  return { ok: true, id: data.id };
}

export async function revokeCoverage(coverageId: string, detachmentId: string)
  : Promise<{ ok: true } | { error: string }> {
  // Admin-only, same as grantCoverage above and grantCoverageBulk below.
  await requireAdmin();
  const gate = await requireSectionEdit('clients');
  if (!gate.ok) return { error: gate.error };
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: 'Not authenticated' };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any)
    .from('dar_supervisor_coverage')
    .update({ revoked_at: new Date().toISOString(), revoked_by_user_id: user.id })
    .eq('id', coverageId);

  if (error) return { error: error.message };

  void logAuditEvent({
    action: AUDIT_ACTIONS.dar.coverage_revoked,
    resourceType: 'dar_supervisor_coverage',
    resourceId: coverageId,
  }).catch(() => {});

  revalidatePath(`/dashboard/admin/clients/detachments/${detachmentId}`);
  return { ok: true };
}

export async function grantCoverageBulk(input: {
  detachmentIds: string[];
  coveringEmployeeId: string;
  from: string;
  until: string;
  reason: string | null;
}): Promise<{ ok: true; count: number } | { error: string }> {
  // Admin-only — bulk grants from non-admin would bypass the per-detachment
  // supervisor scope that the single-grant action relies on.
  await requireAdmin();
  const gate = await requireSectionEdit('clients');
  if (!gate.ok) return { error: gate.error };
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: 'Not authenticated' };
  if (input.detachmentIds.length === 0) return { error: 'No detachments selected' };
  if (input.detachmentIds.length > 50) return { error: 'Too many selected (max 50)' };
  const capError = coverageWindowCapError(input.from, input.until);
  if (capError) return { error: capError };

  const rows = input.detachmentIds.map(id => ({
    detachment_id: id,
    covering_employee_id: input.coveringEmployeeId,
    covering_from: input.from,
    covering_until: input.until,
    reason: input.reason,
    granted_by_user_id: user.id,
  }));

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('dar_supervisor_coverage')
    .insert(rows)
    .select('id, detachment_id');

  if (error) return { error: error.message };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const r of ((data ?? []) as any[])) {
    void logAuditEvent({
      action: AUDIT_ACTIONS.dar.coverage_granted,
      resourceType: 'dar_supervisor_coverage',
      resourceId: r.id,
      metadata: { ...input, bulk: true, detachment_id: r.detachment_id },
    }).catch(() => {});
    revalidatePath(`/dashboard/admin/clients/detachments/${r.detachment_id}`);
  }

  return { ok: true, count: data?.length ?? 0 };
}
