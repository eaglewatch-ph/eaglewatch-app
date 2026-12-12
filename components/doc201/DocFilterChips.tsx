// components/doc201/DocFilterChips.tsx
// The document chips (All docs · License (LESC) · NBI, Police, Barangay · Clinic docs · Neuro · Drug test) shared by the Overview's
// per-document cards: monthly history, by detachment and Renewed guards. Pure markup over DOC201_FILTER_VIEWS: each card owns what a
// pick does. `view` null lights no chip (a hand-picked document set).
import { DOC201_FILTER_VIEWS, type Doc201FilterView } from '@/lib/doc201/doc-filter-views'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export function DocFilterChips({ view, onSelect, ariaLabel, disabled = false }: {
  view: Doc201FilterView | null
  onSelect: (view: Doc201FilterView) => void
  ariaLabel: string
  disabled?: boolean
}) {
  return (
    <div role="group" aria-label={ariaLabel} className="flex flex-wrap items-center gap-2 md:gap-1 rounded-lg bg-muted p-[3px] text-muted-foreground">
      {DOC201_FILTER_VIEWS.map((opt) => (
        <button
          key={opt.id}
          type="button"
          onClick={() => onSelect(opt.id)}
          aria-pressed={view === opt.id}
          disabled={disabled}
          title={opt.title}
          className={cn(
            TAP_MD,
            'inline-flex items-center justify-center rounded-md border border-transparent px-3 py-1 text-xs font-medium whitespace-nowrap transition-all',
            'focus-visible:outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
            view === opt.id ? 'bg-background text-foreground shadow-sm' : 'text-foreground/60 hover:text-foreground',
          )}
        >
          {opt.label}
        </button>
      ))}
    </div>
  )
}
