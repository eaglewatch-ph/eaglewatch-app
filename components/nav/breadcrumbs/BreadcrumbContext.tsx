'use client'

// components/nav/breadcrumbs/BreadcrumbContext.tsx
//
// Lets a page adjust the shell breadcrumb trail (ShellBreadcrumbs, mounted
// once in app/dashboard/layout.tsx) without rendering a trail of its own:
//
//   <BreadcrumbName value={id} label={employee.full_name} />
//       names the dynamic step whose URL segment is `value` ("Details" → name)
//   <SetBreadcrumbs items={[…]} />
//       replaces everything after "Home" — for a page whose useful path is not
//       its URL (e.g. Deviations reached from a Non-Compliance period)
//   <HideBreadcrumbs />
//       no trail on this page
//
// All three are client components taking plain data, so a Server Component
// page can render them directly. Each registration is tied to the pathname it
// was made on, so a stale one can never leak onto the next page mid-navigation.
//
// Registrations live in a store (lib/ui/keyed-registry.ts), not in provider
// state: the provider wraps every page, so a state change here would reach
// every still-streaming Suspense boundary below it and force React to render
// it on the client, leaving the server copy parked as a duplicate.

import { createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { usePathname } from 'next/navigation'
import type { Crumb } from '@/lib/nav/breadcrumbs/build-trail'
import { createKeyedRegistry, emptyRegistrySnapshot, type KeyedRegistry } from '@/lib/ui/keyed-registry'

export type BreadcrumbRegistration = {
  pathname: string
  names?: Record<string, string>
  items?: Crumb[]
  hidden?: boolean
}

const BreadcrumbCtx = createContext<KeyedRegistry<BreadcrumbRegistration> | null>(null)

export function BreadcrumbProvider({ children }: { children: React.ReactNode }) {
  // Created once; the context value never changes, so registering re-renders
  // only the trail (useBreadcrumbRegistrations), never the page under it.
  const [store] = useState(() => createKeyedRegistry<BreadcrumbRegistration>())
  return <BreadcrumbCtx.Provider value={store}>{children}</BreadcrumbCtx.Provider>
}

/** What the pages mounted at `pathname` asked for, merged. */
export function useBreadcrumbRegistrations(pathname: string) {
  const store = useContext(BreadcrumbCtx)
  const registry = useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    store?.getSnapshot ?? emptyRegistrySnapshot<BreadcrumbRegistration>,
    emptyRegistrySnapshot<BreadcrumbRegistration>,
  )
  return useMemo(() => {
    let names: Record<string, string> = {}
    let items: Crumb[] | undefined
    let hidden = false
    for (const reg of Object.values(registry)) {
      if (reg.pathname !== pathname) continue
      if (reg.names) names = { ...names, ...reg.names }
      if (reg.items) items = reg.items
      if (reg.hidden) hidden = true
    }
    return { names, items, hidden }
  }, [registry, pathname])
}

function noopSubscribe() {
  return () => {}
}

// Layout effect so a registered name replaces the fallback before the first
// client paint; plain effect on the server, where neither runs.
const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

function useRegister(reg: Omit<BreadcrumbRegistration, 'pathname'>) {
  const store = useContext(BreadcrumbCtx)
  const key = useId()
  const pathname = usePathname()
  // Serialise so a fresh-but-equal object from a re-render doesn't re-register.
  const serial = JSON.stringify(reg)
  // A method of a store created once per provider, so it never changes.
  const set = store?.set
  useIsoLayoutEffect(() => {
    if (!set) return
    set(key, { ...(JSON.parse(serial) as Omit<BreadcrumbRegistration, 'pathname'>), pathname })
    return () => set(key, null)
  }, [set, key, pathname, serial])
}

/** Names the dynamic step whose raw URL segment is `value`. */
export function BreadcrumbName({ value, label }: { value: string; label: string | null | undefined }) {
  const trimmed = label?.trim()
  useRegister(trimmed ? { names: { [value]: trimmed } } : {})
  return null
}

/** Replaces every step after "Home". The last item is the current page. */
export function SetBreadcrumbs({ items }: { items: Crumb[] }) {
  useRegister({ items })
  return null
}

/** Suppresses the trail on this page. */
export function HideBreadcrumbs() {
  useRegister({ hidden: true })
  return null
}
