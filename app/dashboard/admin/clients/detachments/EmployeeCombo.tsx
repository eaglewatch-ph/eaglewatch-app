'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

interface Option {
  id: string
  full_name: string | null
  employee_type: 'supervisor' | 'sa' | 'guard'
  guard_code?: string | null
  position?: string | null
}

function typeTag(t: Option['employee_type']) {
  return t === 'sa' ? 'SA' : t === 'supervisor' ? 'Supervisor' : 'Guard'
}

function optionLabel(o: Option) {
  const tag = o.position?.trim() || typeTag(o.employee_type)
  // "(Supervisor)" is redundant in the Supervisors / Security Assistants list —
  // everyone there is a supervisor. Drop that one tag, but keep meaningful ones
  // like "(SA)" or a specific position ("Detachment Commander", etc.).
  const suffix = tag === 'Supervisor' ? '' : ` (${tag})`
  return `${o.full_name ?? 'Unnamed'}${o.guard_code ? ` · #${o.guard_code}` : ''}${suffix}`
}

interface EmployeeComboProps {
  options: Option[]
  value: string
  onChange: (id: string) => void
}

interface PanelCoords {
  left: number
  width: number
  maxHeight: number
  top?: number
  bottom?: number
}

export function EmployeeCombo({ options, value, onChange }: EmployeeComboProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [coords, setCoords] = useState<PanelCoords | null>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const selected = value ? options.find((o) => o.id === value) ?? null : null

  // The results list is rendered in a body portal with fixed positioning so it
  // escapes the supervisors table's `overflow-x-auto` + the card's rounded
  // `overflow-hidden` — either of which would otherwise clip it. This computes
  // the panel rect against the trigger, flipping above when there's not enough
  // room below.
  const reposition = useCallback(() => {
    const el = btnRef.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const MARGIN = 8
    const PANEL_MAX = 320
    const spaceBelow = window.innerHeight - r.bottom
    const spaceAbove = r.top
    const openUp = spaceBelow < Math.min(PANEL_MAX, 240) && spaceAbove > spaceBelow
    const width = Math.min(Math.max(r.width, 260), window.innerWidth - 2 * MARGIN)
    let left = r.left
    if (left + width > window.innerWidth - MARGIN) left = window.innerWidth - MARGIN - width
    if (left < MARGIN) left = MARGIN
    if (openUp) {
      setCoords({ left, width, bottom: window.innerHeight - r.top + 4, maxHeight: Math.min(PANEL_MAX, spaceAbove - MARGIN) })
    } else {
      setCoords({ left, width, top: r.bottom + 4, maxHeight: Math.min(PANEL_MAX, spaceBelow - MARGIN) })
    }
  }, [])

  // While open: keep the panel anchored on scroll/resize, close on Escape or an
  // outside click (the panel lives in a portal, so check both refs).
  useEffect(() => {
    if (!open) return
    const onScrollResize = () => reposition()
    // capture=true so scrolls inside the table's own scroll container fire too.
    window.addEventListener('scroll', onScrollResize, true)
    window.addEventListener('resize', onScrollResize)
    function onDocMouseDown(e: MouseEvent) {
      const t = e.target as Node
      if (!btnRef.current?.contains(t) && !panelRef.current?.contains(t)) setOpen(false)
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDocMouseDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('scroll', onScrollResize, true)
      window.removeEventListener('resize', onScrollResize)
      document.removeEventListener('mousedown', onDocMouseDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, reposition])

  const q = query.trim().toLowerCase()
  const filtered = q
    ? options.filter((o) => {
        const hay = `${o.full_name ?? ''} ${o.guard_code ?? ''}`.toLowerCase()
        return hay.includes(q)
      })
    : options

  return (
    <div>
      <button
        ref={btnRef}
        type="button"
        onClick={() => {
          if (open) { setOpen(false); return }
          setQuery('')
          reposition()      // compute coords before the panel renders (no flash)
          setOpen(true)
        }}
        className={cn(TAP_MD, 'w-full text-left border border-gray-300 rounded-md px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 truncate')}
      >
        {selected ? (
          <span className="text-gray-900">{optionLabel(selected)}</span>
        ) : (
          <span className="text-gray-400">— Select —</span>
        )}
      </button>

      {open && coords && typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={panelRef}
            style={{
              position: 'fixed',
              left: coords.left,
              width: coords.width,
              top: coords.top,
              bottom: coords.bottom,
              maxHeight: coords.maxHeight,
              zIndex: 9999,
            }}
            className="flex flex-col bg-white border border-gray-200 rounded-lg shadow-xl overflow-hidden"
          >
            <div className="p-2 border-b border-gray-100 shrink-0">
              <input
                autoFocus
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search by name or guard code…"
                className={cn(TAP_MD, 'w-full text-base md:text-sm border border-gray-200 rounded-md px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-400')}
              />
            </div>
            <div className="overflow-y-auto min-h-0">
              {value && (
                <button
                  type="button"
                  onClick={() => { onChange(''); setOpen(false) }}
                  className={cn(TAP_MD, 'w-full text-left px-3 py-1.5 text-xs text-gray-500 hover:bg-gray-50 border-b border-gray-100')}
                >
                  Clear selection
                </button>
              )}
              {filtered.length === 0 ? (
                <p className="px-3 py-3 text-sm text-gray-400">No matches.</p>
              ) : (
                filtered.slice(0, 200).map((o) => (
                  <button
                    key={o.id}
                    type="button"
                    onClick={() => { onChange(o.id); setOpen(false) }}
                    className={cn(
                      TAP_MD,
                      'block w-full text-left px-3 py-2 text-sm hover:bg-blue-50',
                      o.id === value ? 'bg-blue-50 font-medium text-blue-700' : 'text-gray-700',
                    )}
                  >
                    {optionLabel(o)}
                  </button>
                ))
              )}
              {filtered.length > 200 && (
                <p className="px-3 py-2 text-xs text-gray-400 border-t border-gray-100">
                  Showing first 200 — keep typing to narrow the list.
                </p>
              )}
            </div>
          </div>,
          document.body,
        )}
    </div>
  )
}
