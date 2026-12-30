'use client'

import { Fragment, useEffect, useId, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export type SearchableOption = {
  value: string
  label: string
  hint?: string
  // Optional tally shown right-aligned in the option list (e.g. faceted
  // filter counts). Not shown on the selected trigger.
  count?: number
  // Optional group label. When set, a non-selectable section header is
  // rendered above the first option of each contiguous group. Opt-in:
  // consumers that omit `group` render exactly as before.
  group?: string
  // Optional leading icon (e.g. a client logo/monogram). Rendered on the
  // option row AND the selected trigger. Opt-in: omitting it renders
  // exactly as before.
  icon?: React.ReactNode
}

interface Props {
  value: string
  onChange: (value: string) => void
  options: SearchableOption[]
  placeholder?: string
  emptyText?: string
  className?: string
  /**
   * Extra classes MERGED onto the trigger button (via `cn`, so a `w-56` here
   * genuinely beats the base `w-full` and an `md:min-h-11` beats `TAP_MD`).
   *
   * This used to REPLACE the whole base class string, which meant the two call
   * sites that pass a bare `buttonClassName="w-56"` were rendering a trigger
   * with no border, no background and no height at all. Merging is what both
   * of them wanted, and it is also what keeps the 44px floor from being
   * silently dropped by a width override.
   */
  buttonClassName?: string
  // Highlight ring when the field is "active" (e.g. "View As Officer" yellow ring).
  highlight?: boolean
  // Accessible name for the trigger button when the visible <label> isn't
  // programmatically associated (e.g. filter bars). Maps to aria-label.
  ariaLabel?: string
  /** id for the trigger button, so a visible `<label htmlFor>` names it. */
  id?: string
  /**
   * Form field name. When set, a hidden input carries `value` so the picker can
   * sit inside a plain `<form>` (the trigger is a button, so it submits nothing itself).
   */
  name?: string
  /**
   * Opt-in "Add “typed text”" row, offered when the search text matches no option
   * label exactly (case-insensitive) — mirrors ManagedCombobox's Add row. Resolve
   * `false` to keep the menu open (e.g. the add failed); anything else closes it.
   * The host is responsible for selecting the new entry (via `value`).
   */
  onCreate?: (query: string) => Promise<boolean | void> | boolean | void
  /** Noun for the Add row: "Add “Acme” as a new client". */
  createNoun?: string
}

const MAX_VISIBLE = 200

// Placement of the open panel. `EDGE_GAP` is kept clear of whatever would cut it off; with less than
// `USEFUL_BELOW` under the trigger (EmployeeCombo's figure) it may open upward; `MIN_PANEL` is the search
// box plus two rows, the shortest it gets where the rest can be scrolled to.
const EDGE_GAP = 8
const USEFUL_BELOW = 240
const MIN_PANEL = 160

/** `openedUp`, on a re-measure of an open panel, is the side it is on. */
function placePanel(trigger: HTMLElement, openedUp?: boolean) {
  const r = trigger.getBoundingClientRect()
  // An on-screen keyboard can shrink only the visual viewport; its offset is in the same terms as the rect. Pinch
  // zoom shrinks it too and would make the list tiny, so the layout viewport then.
  const view = window.visualViewport
  const visual = view && view.scale <= 1 ? view : null
  let top = visual ? visual.offsetTop : 0
  let bottom = visual ? visual.offsetTop + visual.height : window.innerHeight
  // Can what runs past the bottom limit be scrolled to? The nearest ancestor that scrolls, clips or is
  // fixed decides; with none of those the page itself scrolls.
  let reachable: boolean | undefined
  // The panel is not portalled, so a scrolling or clipping ancestor (filter sheet, dialog) limits it too.
  for (let el = trigger.parentElement; el && el !== document.body; el = el.parentElement) {
    const { overflowY, position } = getComputedStyle(el)
    if (overflowY && overflowY !== 'visible') {
      const box = el.getBoundingClientRect()
      top = Math.max(top, box.top)
      bottom = Math.min(bottom, box.bottom)
      reachable ??= overflowY === 'auto' || overflowY === 'scroll'
    }
    if (position === 'fixed') {
      reachable ??= false
      break // nothing outside a fixed box clips it
    }
  }
  const below = bottom - r.bottom - EDGE_GAP
  const above = r.top - top - EDGE_GAP
  // Nothing past the top of a box can be scrolled to, so upward never exceeds the room there.
  let up = below < USEFUL_BELOW && above > below && (above >= MIN_PANEL || reachable === false)
  if (openedUp !== undefined) {
    // Stays on its side, or it would jump across the search box being typed in; moves only off an unusable side:
    // to a usable other one or, in a box nothing scrolls, to where it would open now.
    const [side, other] = openedUp ? [above, below] : [below, above]
    if (side >= MIN_PANEL || (other < MIN_PANEL && reachable !== false)) up = openedUp
  }
  const room = up ? above : reachable === false ? below : Math.max(MIN_PANEL, below)
  return { up, maxHeight: Math.max(0, room) }
}

export default function SearchableSelect({
  value,
  onChange,
  options,
  placeholder = '— Select —',
  emptyText = 'No matches.',
  className,
  buttonClassName,
  highlight,
  ariaLabel,
  id,
  name,
  onCreate,
  createNoun,
}: Props) {
  const [open, setOpen] = useState(false)
  const [place, setPlace] = useState<{ up: boolean; maxHeight: number }>()
  const [query, setQuery] = useState('')
  // Keyboard-navigation highlight, mirroring DetachmentPicker/EmployeePicker.
  const [activeIdx, setActiveIdx] = useState(0)
  const [creating, setCreating] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  // Closing unmounts the focused search box; hand focus back to the trigger (as
  // ManagedCombobox does) or a keyboard user lands on <body>, at the top of the page.
  const triggerRef = useRef<HTMLButtonElement>(null)
  const baseId = useId()
  const listboxId = `${baseId}-listbox`

  const selected = options.find((o) => o.value === value) ?? null

  useEffect(() => {
    if (!open) return
    function onDocClick(e: MouseEvent) {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const view = window.visualViewport
    function onResize() {
      const trigger = triggerRef.current
      // With a visual viewport the keyboard may fire either resize, so the side holds for both.
      if (trigger) setPlace((now) => placePanel(trigger, view ? now?.up : undefined))
    }
    document.addEventListener('mousedown', onDocClick)
    window.addEventListener('resize', onResize)
    view?.addEventListener('resize', onResize)
    view?.addEventListener('scroll', onResize)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      window.removeEventListener('resize', onResize)
      view?.removeEventListener('resize', onResize)
      view?.removeEventListener('scroll', onResize)
    }
  }, [open])

  const q = query.trim().toLowerCase()
  const filtered = q
    ? options.filter((o) => `${o.label} ${o.hint ?? ''} ${o.group ?? ''}`.toLowerCase().includes(q))
    : options
  const visible = filtered.slice(0, MAX_VISIBLE)
  const typed = query.trim()
  const showCreate = !!onCreate && typed !== '' &&
    !options.some((o) => o.label.trim().toLowerCase() === typed.toLowerCase())
  // The Add row is the last navigable row, after the visible options.
  const createIdx = visible.length
  const lastIdx = showCreate ? createIdx : visible.length - 1

  // Keep the highlighted option scrolled into view as it moves.
  useEffect(() => {
    if (!open) return
    document.getElementById(`${baseId}-opt-${activeIdx}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIdx, open, baseId])

  function openMenu() {
    // Measured before the panel renders, so it never shows (or takes focus) in the wrong place.
    if (triggerRef.current) setPlace(placePanel(triggerRef.current))
    setOpen(true)
    setQuery('')
    setActiveIdx(0)
  }

  function pick(v: string) {
    onChange(v)
    setOpen(false)
    triggerRef.current?.focus()
  }

  async function runCreate() {
    if (!onCreate || creating || !typed) return
    setCreating(true)
    try {
      const keepOpen = (await onCreate(typed)) === false
      if (!keepOpen) {
        setOpen(false)
        // Only if focus is still ours: the user may have moved on while the add ran.
        const active = document.activeElement
        if (!active || active === document.body || wrapRef.current?.contains(active)) triggerRef.current?.focus()
      }
    } finally {
      setCreating(false)
    }
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (!open) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIdx((i) => Math.min(i + 1, Math.max(0, lastIdx)))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIdx((i) => Math.max(i - 1, 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (showCreate && activeIdx === createIdx) {
        void runCreate()
        return
      }
      const o = visible[activeIdx]
      if (o) pick(o.value)
    } else if (e.key === 'Escape') {
      // stopPropagation so a host Escape handler (e.g. the FilterBar mobile
      // sheet) doesn't also close behind us.
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus()
    }
  }

  // `TAP_MD` (min-h-[44px] md:min-h-0) rather than a bigger `h-*`: below `md`
  // the trigger is 44px, from `md` up the `h-10` it has always had is back
  // untouched — see the SHARED COMPONENTS note in `lib/ui/tap-target.ts`.
  // `text-base md:text-sm` is the other half of the phone story: iOS zooms the
  // page in when a field below 16px takes focus and never zooms back out.
  const buttonCls = cn(
    'w-full h-10 rounded-md border bg-white px-3 text-base md:text-sm text-left truncate focus:outline-none focus:ring-2 focus:ring-blue-400',
    TAP_MD,
    highlight ? 'border-yellow-400 ring-2 ring-yellow-400 text-gray-900' : 'border-gray-300 text-gray-900',
    buttonClassName,
  )

  return (
    <div ref={wrapRef} className={`relative ${className ?? ''}`}>
      {name !== undefined && <input type="hidden" name={name} value={value} />}
      <button
        ref={triggerRef}
        type="button"
        id={id}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => (open ? setOpen(false) : openMenu())}
        className={buttonCls}
      >
        {selected ? (
          <span className="flex items-center gap-1.5 truncate">
            {selected.icon && <span className="shrink-0 inline-flex">{selected.icon}</span>}
            <span className="min-w-0 truncate">
              {selected.label}
              {selected.hint && <span className="text-gray-500"> · {selected.hint}</span>}
            </span>
          </span>
        ) : (
          <span className="text-gray-400 truncate block">{placeholder}</span>
        )}
      </button>

      {open && (
        <div
          style={{ maxHeight: place?.maxHeight }}
          className={`absolute left-0 right-0 z-30 flex flex-col ${place?.up ? 'bottom-full mb-1' : 'mt-1'} bg-white border border-gray-200 rounded-lg shadow-lg overflow-hidden`}
        >
          <div className="shrink-0 p-2 border-b border-gray-100">
            <input
              autoFocus
              role="combobox"
              aria-expanded={open}
              aria-controls={listboxId}
              aria-autocomplete="list"
              aria-label={ariaLabel ? `Search ${ariaLabel}` : undefined}
              aria-activedescendant={visible[activeIdx] || (showCreate && activeIdx === createIdx) ? `${baseId}-opt-${activeIdx}` : undefined}
              value={query}
              onChange={(e) => { setQuery(e.target.value); setActiveIdx(0) }}
              onKeyDown={onKeyDown}
              placeholder="Search…"
              className={`w-full text-base md:text-sm border border-gray-200 rounded-md px-2 py-1.5 text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-400 ${TAP_MD}`}
            />
          </div>
          <div role="listbox" id={listboxId} aria-label={ariaLabel} className="max-h-72 min-h-0 overflow-y-auto">
            {value && (
              <button
                type="button"
                onClick={() => pick('')}
                className={`flex w-full items-center text-left px-3 py-1.5 text-xs text-gray-500 hover:bg-gray-50 border-b border-gray-100 ${TAP_MD}`}
              >
                Clear selection
              </button>
            )}
            {visible.length === 0 ? (
              !showCreate && <p className="px-3 py-3 text-sm text-gray-400">{emptyText}</p>
            ) : (
              visible.map((o, i) => (
                <Fragment key={o.value}>
                  {o.group != null && o.group !== visible[i - 1]?.group && (
                    <div
                      role="presentation"
                      className="px-3 pt-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-400 bg-gray-50"
                    >
                      {o.group}
                    </div>
                  )}
                  <button
                    id={`${baseId}-opt-${i}`}
                    role="option"
                    aria-selected={o.value === value}
                    type="button"
                    onMouseEnter={() => setActiveIdx(i)}
                    onClick={() => pick(o.value)}
                    className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm ${TAP_MD} ${
                      i === activeIdx ? 'bg-blue-50' : ''
                    } ${o.value === value ? 'font-medium text-blue-700' : 'text-gray-700'}`}
                  >
                    {o.icon && <span className="shrink-0 inline-flex">{o.icon}</span>}
                    <span className="truncate">
                      {o.label}
                      {o.hint && <span className="text-xs text-gray-400 ml-2">{o.hint}</span>}
                    </span>
                    {o.count != null && (
                      <span className="ml-auto shrink-0 text-xs tabular-nums text-gray-400">{o.count.toLocaleString('en-PH')}</span>
                    )}
                  </button>
                </Fragment>
              ))
            )}
            {showCreate && (
              <button
                id={`${baseId}-opt-${createIdx}`}
                role="option"
                aria-selected={false}
                type="button"
                disabled={creating}
                onMouseEnter={() => setActiveIdx(createIdx)}
                onClick={() => void runCreate()}
                className={`flex w-full items-center px-3 py-2 text-left text-sm text-blue-700 border-t border-gray-100 disabled:opacity-50 ${TAP_MD} ${
                  activeIdx === createIdx ? 'bg-blue-50' : ''
                }`}
              >
                <span className="truncate">
                  {creating ? 'Adding…' : `Add “${typed}”${createNoun ? ` as a new ${createNoun}` : ''}`}
                </span>
              </button>
            )}
            {filtered.length > MAX_VISIBLE && (
              <p className="px-3 py-2 text-xs text-gray-400 border-t border-gray-100">
                Showing first {MAX_VISIBLE} — keep typing to narrow.
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
