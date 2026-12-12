// app/dashboard/admin/manhour/dar/[detachment_id]/[date]/HandoverNotesPanel.tsx
'use client';

import { cn } from '@/lib/utils';
import { TAP_MD } from '@/lib/ui/tap-target';

type Note = { shift: 'DS' | 'NS'; notes: string; supervisor_id: string | null; created_at: string };

export function HandoverNotesPanel(props: {
  handover: Note[];
  onChange: (next: Note[]) => void;
}) {
  const get = (s: 'DS'|'NS') => props.handover.find(h => h.shift === s)?.notes ?? '';
  const set = (s: 'DS'|'NS', notes: string) => {
    const others = props.handover.filter(h => h.shift !== s);
    if (notes.trim()) {
      props.onChange([...others, { shift: s, notes, supervisor_id: null, created_at: new Date().toISOString() }]);
    } else {
      props.onChange(others);
    }
  };

  return (
    <section className="border rounded-lg p-3 bg-white">
      <h3 className="text-sm font-semibold mb-2">Handover notes</h3>
      <div className="grid grid-cols-2 gap-3">
        {(['DS','NS'] as const).map(s => (
          <div key={s}>
            <label className="text-xs uppercase text-zinc-500 mb-1 block">{s === 'DS' ? 'Day shift' : 'Night shift'}</label>
            <textarea rows={3} className={cn('w-full border rounded px-2 py-1.5 text-base md:text-sm', TAP_MD)}
              value={get(s)} onChange={e => set(s, e.target.value)}
              placeholder="What does the incoming supervisor need to know?" />
          </div>
        ))}
      </div>
    </section>
  );
}
