import { cn } from '@/lib/utils'

/** How a detachment sits in a main / sub group, as shown on the Detachments list. Plain data, safe across the RSC boundary. */
export type DetachmentRelation = { kind: 'sub'; mainName: string } | { kind: 'main'; subCount: number } | null

/** The small "Sub of {main}" / "Main · N subs" pill beside a detachment's name. Renders nothing for an ungrouped one. */
export default function RelationBadge({ relation, className }: { relation: DetachmentRelation; className?: string }) {
  if (!relation) return null
  const sub = relation.kind === 'sub'
  const text = sub ? `Sub of ${relation.mainName}` : `Main · ${relation.subCount} ${relation.subCount === 1 ? 'sub' : 'subs'}`
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none whitespace-nowrap',
        sub ? 'border-sky-200 bg-sky-50 text-sky-800' : 'border-violet-200 bg-violet-50 text-violet-800',
        className,
      )}
    >
      {text}
    </span>
  )
}
