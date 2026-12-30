// app/dashboard/admin/manhour/dar/[detachment_id]/[date]/photo-actions.ts
'use server';

import { retiredRefMessage } from '@/lib/storage/retired-ref-error';
import { createAdminClient } from '@/lib/supabase/admin';
import { requireAdmin } from '@/lib/auth';
import { requireSectionEdit } from '@/lib/admin-rbac/require';
import { createClient } from '@/lib/supabase/server';
import { gate, rateLimitError } from '@/lib/rate-limit/wrap';
import { safeExtension } from '@/lib/storage/safe-extension';
import { mediaPath } from '@/lib/storage/media-ref';

const BUCKET = 'photos';
const FOLDER = 'dar-evidence';

export async function uploadDARPhoto(input: {
  darEntryId: string;
  filename: string;
  data: Uint8Array;
  mime: string;
}): Promise<{ url?: string; error?: string }> {
  try {
    // requireAdmin() is the role-check; requireSectionEdit is the CLASSIFICATION
    // axis on top of it. Neither is sufficient alone — requireSectionEdit returns
    // { ok: true } for every non-admin, and requireAdmin() admits an admin whose
    // classification is read-only here. Key is 'manhour' — the only caller sits
    // under /dashboard/admin/manhour/dar/[detachment_id]/[date].
    await requireAdmin();
    const sectionGate = await requireSectionEdit('manhour');
    if (!sectionGate.ok) return { error: sectionGate.error };
    const supabase = await createClient();

    // Rate limit: 150/hr per admin. This is the one genuinely per-item write in
    // the DAR family — PhotoEvidenceCell calls it once PER SELECTED FILE, per
    // post cell, so a single encoding session fans out to many calls, and each
    // one costs a storage object. requireAdmin() returns void, so the actor is
    // resolved here rather than reused from the gate.
    //
    // This also gives `photo_upload` its first real caller: the limit has been
    // defined in lib/rate-limit/limits.ts all along but was only ever reachable
    // through lib/storage/upload-photo-server.ts, which nothing in the app
    // imports — so until now it gated nothing.
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return { error: 'Not authenticated' };
    const limit = await gate('photo_upload', `user:${user.id}`, { userId: user.id });
    if (!limit.allowed) return { error: rateLimitError(limit, 'photo_upload').message };

    const admin = createAdminClient();

    const ext = safeExtension({ name: input.filename, type: input.mime }, 'jpg');
    const safeName = `${input.darEntryId}-${Date.now()}.${ext}`;
    const path = `${FOLDER}/${input.darEntryId}/${safeName}`;

    const { error: upErr } = await admin.storage.from(BUCKET).upload(path, input.data, {
      contentType: input.mime, upsert: false,
    });
    if (upErr) return { error: upErr.message };

    const url = mediaPath({ bucket: BUCKET, key: path });

    // Append URL to dar_entries.photo_urls.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: row } = await (supabase as any).from('dar_entries')
      .select('photo_urls').eq('id', input.darEntryId).single();
    const next = [...(row?.photo_urls ?? []), url];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: updErr } = await (supabase as any).from('dar_entries')
      .update({ photo_urls: next }).eq('id', input.darEntryId);
    if (updErr) return { error: retiredRefMessage(updErr) ?? updErr.message };

    return { url };
  } catch (e: unknown) {
    const err = e as { digest?: string; message?: string };
    if (err?.digest?.startsWith('NEXT_REDIRECT')) throw e;
    return { error: err?.message ?? 'Upload failed' };
  }
}
