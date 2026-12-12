'use client'

import { createContext, useContext, useState, useMemo, ReactNode } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'

type Ctx = {
  isOpen: (key: string) => boolean
  toggle: (key: string) => void
  /** Idempotent: opens the SA, never closes it (the Groups strip's jump links use this). */
  open: (key: string) => void
  allExpanded: boolean
  toggleAll: () => void
}

const ManpowerCollapseContext = createContext<Ctx | null>(null)

export function ManpowerCollapseProvider({
  allSaKeys,
  children,
}: {
  allSaKeys: string[]
  children: ReactNode
}) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set())

  const value = useMemo<Ctx>(() => {
    const allExpanded = allSaKeys.length > 0 && allSaKeys.every((k) => expanded.has(k))
    return {
      isOpen: (key) => expanded.has(key),
      toggle: (key) =>
        setExpanded((prev) => {
          const next = new Set(prev)
          if (next.has(key)) next.delete(key); else next.add(key)
          return next
        }),
      open: (key) =>
        setExpanded((prev) => (prev.has(key) ? prev : new Set(prev).add(key))),
      allExpanded,
      toggleAll: () =>
        setExpanded(allExpanded ? new Set() : new Set(allSaKeys)),
    }
  }, [expanded, allSaKeys])

  return (
    <ManpowerCollapseContext.Provider value={value}>{children}</ManpowerCollapseContext.Provider>
  )
}

export function useManpowerCollapse() {
  const ctx = useContext(ManpowerCollapseContext)
  if (!ctx) throw new Error('ManpowerCollapseProvider missing')
  return ctx
}

/** Like useManpowerCollapse, but null (not a throw) when there is no provider. For callers that also live on
 *  pages with no collapsible SA sections (the Groups strip on Master Lists › Stores): no provider = every SA is open. */
export function useOptionalManpowerCollapse(): Ctx | null {
  return useContext(ManpowerCollapseContext)
}

export function ExpandCollapseAllButton() {
  const { allExpanded, toggleAll } = useManpowerCollapse()
  return (
    <button
      onClick={toggleAll}
      className={`border border-gray-300 rounded-lg px-3 py-1.5 text-sm bg-white hover:bg-gray-50 text-gray-700 inline-flex items-center ${TAP_MD}`}
    >
      {allExpanded ? 'Collapse all' : 'Expand all'}
    </button>
  )
}

export function CollapsibleSA({
  saKey,
  saName,
  branchCount,
  summary,
  children,
  variant = 'desktop',
  readOnly = false,
}: {
  saKey: string
  saName: string
  branchCount: number
  summary?: ReactNode
  children: ReactNode
  variant?: 'desktop' | 'mobile'
  /** Disables the edit controls inside the SA — never its header. A disabled
   *  <fieldset> disables every button under it, so a page must not wrap a
   *  CollapsibleSA in one: the read-only gate lives here, below the toggle. */
  readOnly?: boolean
}) {
  const { isOpen, toggle } = useManpowerCollapse()
  const open = isOpen(saKey)
  return (
    <div className="space-y-1">
      <button
        type="button"
        onClick={() => toggle(saKey)}
        className={`w-full flex items-center gap-2 ${variant === 'desktop' ? 'px-2' : ''} py-2 rounded-lg hover:bg-gray-100 text-left ${TAP_MD}`}
      >
        <span className="text-xs text-gray-500 w-4">{open ? '▼' : '▶'}</span>
        <div className="w-1 h-5 rounded-full bg-blue-600" />
        <span className="text-sm font-bold text-gray-800">{saName}</span>
        <span className="text-xs text-gray-400">
          {branchCount} branch{branchCount !== 1 ? 'es' : ''}
        </span>
        {summary && <span className="ml-auto">{summary}</span>}
      </button>
      {open && (
        <fieldset disabled={readOnly} className="contents">{children}</fieldset>
      )}
    </div>
  )
}
