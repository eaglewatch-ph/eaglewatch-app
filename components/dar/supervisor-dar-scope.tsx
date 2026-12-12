'use client'
// DARMobileCards and SupervisorHandoverPanel are SIBLINGS rendered by a Server Component page, so the
// filing step (which runs from the cards' Submit) cannot reach the panel by props. One scope per
// detachment section carries the panel's handle and the "locked" flag (the panel is read-only while the
// submit runs). Renders no element of its own, so the page layout is unchanged. Null outside a scope.
import { createContext, useContext, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { SupervisorHandoverPanelHandle } from './SupervisorHandoverPanel'

type Scope = {
  handoverRef: RefObject<SupervisorHandoverPanelHandle | null>
  locked: boolean
  setLocked: (v: boolean) => void
}
const Ctx = createContext<Scope | null>(null)

export function SupervisorDarScope({ children }: { children: ReactNode }) {
  const handoverRef = useRef<SupervisorHandoverPanelHandle | null>(null)
  const [locked, setLocked] = useState(false)
  const value = useMemo(() => ({ handoverRef, locked, setLocked }), [locked])
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useSupervisorDarScope(): Scope | null {
  return useContext(Ctx)
}
