// app/dashboard/admin/manhour/dar/[detachment_id]/[date]/UnmannedReasonDialog.tsx
'use client';

import { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target';

const PRESETS = [
  'No reliever available',
  'AWOL — replacement pending',
  'Sudden emergency leave',
  'Borrowed by other detachment',
  'Other',
];

export function UnmannedReasonDialog(props: {
  open: boolean;
  initialReason: string;
  onClose: () => void;
  onSave: (reason: string) => void;
}) {
  const [preset, setPreset] = useState<string>(
    PRESETS.includes(props.initialReason) ? props.initialReason : 'Other'
  );
  const [detail, setDetail] = useState<string>(
    PRESETS.includes(props.initialReason) ? '' : props.initialReason
  );

  useEffect(() => {
    if (!props.open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') props.onClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [props.open, props.onClose]);

  if (!props.open) return null;

  return (
    <div
      className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center"
      onClick={props.onClose}
      // tap-ok: full-screen modal backdrop (fixed inset-0, bg-black/30) whose
      // only handler is click-outside-to-close — already far larger than
      // 44px in both axes; the dialog card inside is the real target
    >
      <div className="bg-white rounded-lg p-5 w-[460px] max-w-[90vw]" onClick={e => e.stopPropagation()}>
        <h3 className="font-semibold mb-3">Unmanned post — reason required</h3>
        <label className="block text-sm font-medium mb-1">Reason</label>
        <select className={cn('w-full border rounded px-2 py-1.5 mb-3', TAP_SELECT_MD)}
          value={preset} onChange={e => setPreset(e.target.value)}>
          {PRESETS.map(p => <option key={p}>{p}</option>)}
        </select>
        {preset === 'Other' && (
          <textarea className={cn('w-full border rounded px-2 py-1.5 mb-3', TAP_MD)} rows={3}
            placeholder="Describe the reason"
            value={detail} onChange={e => setDetail(e.target.value)} />
        )}
        <div className="flex justify-end gap-2">
          <button onClick={props.onClose} className={cn('px-3 py-1.5 rounded bg-zinc-100', TAP_MD)}>Cancel</button>
          <button onClick={() => props.onSave(preset === 'Other' ? detail.trim() : preset)}
            className={cn('px-3 py-1.5 rounded bg-rose-600 text-white disabled:opacity-50', TAP_MD)}
            disabled={preset === 'Other' && !detail.trim()}>
            Save reason
          </button>
        </div>
      </div>
    </div>
  );
}
