// app/dashboard/admin/manhour/dar/[detachment_id]/[date]/CriticalIncidentBanner.tsx
import Link from 'next/link';
import { cn } from '@/lib/utils';
import { TAP_MD } from '@/lib/ui/tap-target';
import { PhtDateTime } from '@/components/datetime/PhtDateTime';

type Incident = {
  id: string;
  risk_category: 'blue' | 'red' | 'orange' | 'green';
  who_text: string | null;
  what_text: string | null;
  where_text: string | null;
  incident_date: string;
  photo_urls: string[];
};

const COLOR: Record<Incident['risk_category'], string> = {
  red:    'bg-rose-50 border-rose-300 text-rose-900',
  orange: 'bg-amber-50 border-amber-300 text-amber-900',
  blue:   'bg-sky-50 border-sky-300 text-sky-900',
  green:  'bg-emerald-50 border-emerald-300 text-emerald-900',
};

export function CriticalIncidentBanner({ incidents }: { incidents: Incident[] }) {
  if (!incidents.length) return null;
  const order = { red: 0, orange: 1, blue: 2, green: 3 } as const;
  const sorted = [...incidents].sort((a, b) => order[a.risk_category] - order[b.risk_category]);

  return (
    <div className="space-y-2 mb-4">
      {sorted.map(i => (
        <div key={i.id} className={`border rounded-lg px-3 py-2 ${COLOR[i.risk_category]}`}>
          <div className="text-xs uppercase font-semibold mb-0.5">
            Critical incident · {i.risk_category}
            <PhtDateTime value={new Date(i.incident_date)} preset="numeric" className="ml-2 font-normal text-[11px] opacity-75" />
          </div>
          <div className="text-sm">
            {i.what_text ?? '—'}
            {i.where_text ? <span className="opacity-80"> · {i.where_text}</span> : null}
          </div>
          <Link href={`/dashboard/reports/securityassistant/critical-incident?id=${i.id}`}
            className={cn('text-xs underline mt-1 inline-flex items-center', TAP_MD)}>view full report →</Link>
        </div>
      ))}
    </div>
  );
}
