// app/dashboard/admin/manhour/dar/[detachment_id]/[date]/PhotoEvidenceCell.tsx
'use client';

import { photoHref } from '@/lib/storage/media-href'
import { useState, useTransition } from 'react';
import PhotoInput from '@/components/reports/PhotoInput';
import PhotoLightbox from '@/components/PhotoLightbox';
import { uploadDARPhoto } from './photo-actions';
import { isNextRedirect } from '@/lib/offline/queue-handlers';
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy';
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text';
import { cn } from '@/lib/utils';
import { TAP_MD } from '@/lib/ui/tap-target';
import PhotoThumb from '@/components/PhotoThumb';
import { isSignedOutRejection } from '@/lib/auth/signed-out';

export function PhotoEvidenceCell(props: {
  darEntryId: string;
  photoUrls: string[];
  onUpdate: (urls: string[]) => void;
}) {
  const [pending, start] = useTransition();
  const [err, setErr] = useState<string | null>(null);
  // Set when an upload call itself rejected (the photo may have landed unseen): offers a manual reload to check.
  const [uncertain, setUncertain] = useState(false);
  // PhotoInput is compressing the picked files: they have not reached onFiles yet, so `pending` alone leaves a gap.
  const [optimizing, setOptimizing] = useState(false);

  const onFiles = (files: File[]) => {
    if (!files.length) return;
    start(async () => {
      setErr(null);
      setUncertain(false);
      try {
        // props.photoUrls is frozen at the render that started this batch, so accumulate locally: the server
        // appends per call, and this keeps the list in step with the DB even if a later file errors.
        const urls = [...props.photoUrls];
        for (const f of files) {
          const buf = await f.arrayBuffer();
          const res = await uploadDARPhoto({
            darEntryId: props.darEntryId,
            filename: f.name,
            data: new Uint8Array(buf),
            mime: f.type || 'image/jpeg',
          });
          if (res.error) { setErr(res.error); return; }
          if (res.url) { urls.push(res.url); props.onUpdate([...urls]); }
        }
      } catch (e: unknown) {
        if (isNextRedirect(e)) return;
        addBreadcrumbLazy('action.rejected', 'dar:upload-photo');
        // The call itself rejected (network drop, deploy): the photo may already be saved. The thumbnails live in
        // DARForm's local rows (seeded from props once), so a refresh cannot show it — reloading would, but
        // drops unsaved edits, so it is the user's call: offer it instead of doing it for them.
        setErr(actionFailureText(e, maybeDoneText('Upload', 'uploaded')));
        // Signed out: nothing was saved, and the offered reload would be redirected to /login — so no reload button.
        setUncertain(!isSignedOutRejection(e));
      }
    });
  };

  return (
    <div className="flex items-center gap-1 flex-wrap">
      {props.photoUrls.map((u, i) => (
        <PhotoLightbox key={u} src={photoHref(u) ?? ''} alt={`evidence ${i+1}`}>
          <PhotoThumb src={u} alt="" className="w-8 h-8 rounded border object-cover" />
        </PhotoLightbox>
      ))}
      <PhotoInput
        name={`dar-photo-${props.darEntryId}`}
        onFilesSelected={onFiles}
        sourceFieldName={`dar-photo-${props.darEntryId}-src`}
        multiple
        // A pick during an upload would start a 2nd batch from the same stale props.photoUrls (dropping the 1st url) and race the server's append.
        disabled={pending || optimizing}
        onBusyChange={setOptimizing}
      />
      {pending && <span className="text-xs text-zinc-500">uploading…</span>}
      {err && <span className="text-xs text-rose-700">{err}</span>}
      {uncertain && (
        <button type="button" onClick={() => location.reload()}
          title="Reloads the page — unsaved changes on this page will be lost."
          className={cn('text-xs text-blue-700 underline', TAP_MD)}>
          Reload to check (unsaved changes are lost)
        </button>
      )}
    </div>
  );
}
