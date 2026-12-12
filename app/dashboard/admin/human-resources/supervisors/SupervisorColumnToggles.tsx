'use client'

import { useEffect, useState } from 'react'
import { COLUMN_GROUPS, type ColumnGroupKey } from '@/lib/supervisors/column-groups'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const STORAGE_KEY = 'eaglewatch.supervisors.cols.v1'

function readStored(): Set<ColumnGroupKey> {
  if (typeof window === 'undefined') return new Set()
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return new Set()
    const arr = JSON.parse(raw) as unknown
    if (!Array.isArray(arr)) return new Set()
    const valid: ColumnGroupKey[] = ['license', 'screening', 'allowance', 'training']
    return new Set(arr.filter((k): k is ColumnGroupKey => valid.includes(k as ColumnGroupKey)))
  } catch {
    return new Set()
  }
}

function writeStored(active: Set<ColumnGroupKey>): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(Array.from(active)))
  } catch {
    // ignore
  }
}

/**
 * Renders the column-group toggle pills + an inline `<style>` block that
 * hides every `data-col-group` cell on the table by default, then reveals
 * the groups the user has turned on. Toggling is purely client-side —
 * no server round-trip, no row re-fetch.
 *
 * The server-rendered table always emits all 23 columns, so the only
 * thing this component controls is visibility via CSS.
 */
export default function SupervisorColumnToggles() {
  // Hydration-safe: initial state matches server (empty) so the SSR
  // markup and the first client render produce identical `<style>`,
  // then we sync from localStorage in an effect.
  const [active, setActive] = useState<Set<ColumnGroupKey>>(() => new Set())
  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    setActive(readStored())
    setMounted(true)
  }, [])

  function toggle(key: ColumnGroupKey) {
    setActive((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      writeStored(next)
      return next
    })
  }

  function clear() {
    const empty = new Set<ColumnGroupKey>()
    setActive(empty)
    writeStored(empty)
  }

  function showAll() {
    const full = new Set<ColumnGroupKey>(COLUMN_GROUPS.map((g) => g.key))
    setActive(full)
    writeStored(full)
  }

  // Build CSS:
  //   • Default: hide every cell tagged with a data-col-group attribute.
  //   • Override: for each active group, restore default display.
  // Using `display: revert` so <th>/<td> snap back to table-cell.
  const reveals = Array.from(active)
    .map((k) => `[data-col-group="${k}"] { display: revert; }`)
    .join('\n')
  const css = `[data-col-group] { display: none; }\n${reveals}`

  return (
    <>
      <style>{css}</style>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 mt-2">
        <span className="text-xs uppercase tracking-wide font-semibold text-slate-500 mr-1">Columns</span>
        {COLUMN_GROUPS.map(({ key, label, widthCols }) => {
          const on = active.has(key)
          return (
            <button
              key={key}
              type="button"
              onClick={() => toggle(key)}
              aria-pressed={on}
              suppressHydrationWarning
              className={cn(TAP_MD, `text-xs px-2.5 py-1 rounded-full border transition-colors ${
                on
                  ? 'bg-blue-600 text-white border-blue-600 hover:bg-blue-700'
                  : 'bg-white text-slate-700 border-slate-300 hover:border-slate-400 hover:bg-slate-50'
              }`)}
            >
              {on ? '−' : '+'} {label}
              <span className={`ml-1 text-[10px] ${on ? 'text-blue-100' : 'text-slate-400'}`}>
                ({widthCols})
              </span>
            </button>
          )
        })}
        {mounted && active.size < COLUMN_GROUPS.length && (
          <button
            type="button"
            onClick={showAll}
            className={cn(TAP_MD, 'text-xs text-blue-600 hover:text-blue-800 font-medium underline-offset-2 hover:underline ml-1')}
          >
            Show all
          </button>
        )}
        {mounted && active.size > 0 && (
          <button
            type="button"
            onClick={clear}
            className={cn(TAP_MD, 'text-xs text-slate-500 hover:text-slate-800 underline-offset-2 hover:underline ml-1')}
          >
            Hide all
          </button>
        )}
      </div>
    </>
  )
}
