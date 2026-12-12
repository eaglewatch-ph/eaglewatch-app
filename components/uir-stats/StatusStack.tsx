import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { UIR_STATUSES, type UirStatus } from '@/lib/uir-stats/types'
import { STATUS_LABEL } from '@/lib/uir-stats/format'

export const STATUS_BG: Record<UirStatus, string> = {
  pending: 'bg-amber-600', for_revision: 'bg-violet-600', approved: 'bg-emerald-700', rejected: 'bg-rose-600',
}

type Props<K extends string> = {
  split: Record<K, number>
  onPick?: (s: K) => void
} & (
  | {
      /** Segment order. Defaults to the UIR statuses; CI passes its three stages. */
      keys: readonly K[]
      labels: Record<K, string>
      colors: Record<K, string>
    }
  | { keys?: undefined; labels?: undefined; colors?: undefined }
)

export function StatusStack<K extends string = UirStatus>({ split, onPick, keys, labels, colors }: Props<K>) {
  const ks = (keys ?? (UIR_STATUSES as unknown as readonly K[]))
  const lbl = (labels ?? (STATUS_LABEL as unknown as Record<K, string>))
  const bg = (colors ?? (STATUS_BG as unknown as Record<K, string>))
  const total = ks.reduce((a, s) => a + (split[s] ?? 0), 0)
  return (
    <div>
      {/* h-11 (44px) below md, back to the compact 22px bar from md up — the
          segments below stretch to fill this height (flex default
          align-items: stretch), so growing the CONTAINER is what keeps a
          segment's own tap target un-clipped by this row's `overflow-hidden`;
          a min-height on a segment alone would just get clipped at 22px. */}
      {/* No role="img" here. It would present the whole bar as one atomic image and
          swallow every segment button's name and role. A segment's only visible text
          is its percentage, blank below 8% ({pct >= 8 ? ... : ''}), so each segment now
          carries its own aria-label with the status label and its count. */}
      <div className="flex h-11 overflow-hidden rounded-md border border-gray-200 md:h-[22px]">
        {ks.map((s) => {
          const n = split[s] ?? 0
          const pct = total ? (n / total) * 100 : 0
          if (n === 0) return null
          return (
            <button key={s} type="button" onClick={() => onPick?.(s)} title={`${lbl[s]} ${n.toLocaleString('en-PH')}`}
              aria-label={`${lbl[s]} ${n.toLocaleString('en-PH')}`}
              style={{ flex: n }} className={cn(TAP_MD, 'flex min-w-[2px] items-center justify-center text-[11px] font-bold text-white', bg[s])}>
              {pct >= 8 ? `${Math.round(pct)}%` : ''}
            </button>
          )
        })}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-700">
        {ks.map((s) => (
          <span key={s} className="inline-flex items-center gap-1.5">
            <i className={cn('inline-block h-2.5 w-2.5 rounded-full', bg[s])} />
            {lbl[s]} <b>{(split[s] ?? 0).toLocaleString('en-PH')}</b>
          </span>
        ))}
      </div>
    </div>
  )
}
