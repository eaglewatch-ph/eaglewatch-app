'use server';

import { createClient } from '@/lib/supabase/server';
import { getAdminContext } from '@/lib/auth';
import { requireSectionEdit } from '@/lib/admin-rbac/require';
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log';
import { revalidatePath } from 'next/cache';

/**
 * Per-detachment Arrival Sound-off enrollment toggle. Flips
 * `detachments.is_arrival_soundoff_enabled` — one of the two gates the feature
 * requires (the other is the global `ARRIVAL_SOUNDOFF_ENABLED` env kill-switch).
 * Mirrors toggleDarEnrollment (admin-gated, audited, revalidated).
 */
export async function toggleArrivalSoundoffEnrollment(
  detachmentId: string,
  nextValue: boolean,
): Promise<{ ok: true } | { error: string }> {
  try {
    // getAdminContext gates the admin role AND returns userId for the audit stamp;
    // requireSectionEdit adds the clients classification axis, which the role
    // check can't see (a read-only-clients admin must not mutate).
    const { userId } = await getAdminContext();
    const gate = await requireSectionEdit('clients');
    if (!gate.ok) return { error: gate.error };
    const supabase = await createClient();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any)
      .from('detachments')
      .update({ is_arrival_soundoff_enabled: nextValue })
      .eq('id', detachmentId);

    if (error) return { error: error.message };

    void logAuditEvent({
      action: AUDIT_ACTIONS.detachment.arrival_soundoff_changed,
      actor: { id: userId },
      resourceType: 'detachments',
      resourceId: detachmentId,
      metadata: { is_arrival_soundoff_enabled: nextValue },
    }).catch(() => {});

    revalidatePath(`/dashboard/admin/clients/detachments/${detachmentId}`);
    return { ok: true };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: e?.message ?? 'Failed to toggle Arrival Sound-off' };
  }
}

/**
 * Per-detachment Arrival Sound-off window overrides (grace + reminder minutes)
 * and escalation-tier overrides (tier1 + tier2 minutes).
 * NULL = inherit the global default (App Settings). Out-of-range values are
 * normalized to NULL so a bad input falls back to the global rather than
 * persisting nonsense. Mirrors toggleArrivalSoundoffEnrollment (admin-gated,
 * audited via the same audit action, revalidated).
 */
export async function saveArrivalSoundoffWindows(
  detachmentId: string,
  graceMinutes: number | null,
  reminderMinutes: number | null,
  tier1Minutes: number | null,
  tier2Minutes: number | null,
): Promise<{ ok: true } | { error: string }> {
  try {
    const { userId } = await getAdminContext();
    const gate = await requireSectionEdit('clients');
    if (!gate.ok) return { error: gate.error };
    const supabase = await createClient();

    // Normalize: out-of-range → null (inherit the global default).
    const grace =
      graceMinutes != null && graceMinutes >= 0 && graceMinutes <= 1440 ? graceMinutes : null;
    const reminder =
      reminderMinutes != null && reminderMinutes >= 0 && reminderMinutes <= 240 ? reminderMinutes : null;
    const tier1 =
      tier1Minutes != null && tier1Minutes >= 1 && tier1Minutes <= 1440 ? tier1Minutes : null;
    const tier2 =
      tier2Minutes != null && tier2Minutes >= 1 && tier2Minutes <= 1440 ? tier2Minutes : null;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any)
      .from('detachments')
      .update({
        arrival_grace_minutes: grace,
        arrival_reminder_minutes: reminder,
        arrival_escalation_tier1_minutes: tier1,
        arrival_escalation_tier2_minutes: tier2,
      })
      .eq('id', detachmentId);

    if (error) return { error: error.message };

    void logAuditEvent({
      action: AUDIT_ACTIONS.detachment.arrival_soundoff_changed,
      actor: { id: userId },
      resourceType: 'detachments',
      resourceId: detachmentId,
      metadata: {
        arrival_grace_minutes: grace,
        arrival_reminder_minutes: reminder,
        arrival_escalation_tier1_minutes: tier1,
        arrival_escalation_tier2_minutes: tier2,
      },
    }).catch(() => {});

    revalidatePath(`/dashboard/admin/clients/detachments/${detachmentId}`);
    return { ok: true };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (e: any) {
    if (e?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: e?.message ?? 'Failed to save Arrival Sound-off windows' };
  }
}
