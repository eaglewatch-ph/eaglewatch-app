// components/stats/BasisProvider.tsx
// Puts the basis/date contract (lib/stats/basis.ts) in front of every card on a
// statistics dashboard, from ONE place per dashboard.
//
// WHY A CONTEXT RATHER THAN A PROP. `ChartCard` already receives the card `id`, and the
// per-card registry (lib/{ci,uir}-stats/basis.ts) is keyed by exactly that id -- so the
// declaration is fully determined by what ChartCard already knows plus the page basis.
// Threading a `basis` prop instead would mean adding and forwarding one to all ~60 card
// components, and any card whose author forgot it would render with no declaration, which
// is the failure mode the ruling exists to remove ("no card may pick a basis silently").
// With the provider, a card declares because it renders through ChartCard at all.
'use client'
import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { declareBasis, type BasisDeclaration, type BasisSpec, type DateBasis } from '@/lib/stats/basis'

type Ctx = {
  /** The dashboard's per-card registry, already narrowed to a string lookup. */
  lookup: (card: string) => BasisSpec
  /** The basis the page's own window is on, from the filter bar. */
  pageBasis: DateBasis
}

const BasisContext = createContext<Ctx | null>(null)

export function StatsBasisProvider({ lookup, pageBasis, children }: Ctx & { children: ReactNode }) {
  const value = useMemo(() => ({ lookup, pageBasis }), [lookup, pageBasis])
  return <BasisContext.Provider value={value}>{children}</BasisContext.Provider>
}

/**
 * The declaration for one card. `override` wins when a caller has already computed one
 * (nothing does today; it exists so a card with a genuinely dynamic basis does not have to
 * fight the registry). Returns `undefined` outside a provider -- a ChartCard rendered in a
 * test or on some other page then behaves exactly as it did before this contract existed,
 * rather than asserting a basis it cannot know.
 */
export function useCardBasis(card: string, override?: BasisDeclaration): BasisDeclaration | undefined {
  const ctx = useContext(BasisContext)
  return useMemo(() => {
    if (override) return override
    if (!ctx) return undefined
    return declareBasis(ctx.lookup(card), ctx.pageBasis)
  }, [ctx, card, override])
}

/** The raw spec, for the drill layer's benefit inside a client component. */
export function useBasisSpec(card: string): BasisSpec | undefined {
  const ctx = useContext(BasisContext)
  return ctx ? ctx.lookup(card) : undefined
}
