'use client'
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'

export function ScrollHintRow({ children, className = '', scrollRef }: {
  children: ReactNode
  className?: string
  /** For a caller that moves the scroll position itself. */
  scrollRef?: RefObject<HTMLDivElement | null>
}) {
  const ownRef = useRef<HTMLDivElement>(null)
  const ref = scrollRef ?? ownRef
  const [atEnd, setAtEnd] = useState(true)
  const [overflowing, setOverflowing] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const update = () => {
      const max = el.scrollWidth - el.clientWidth
      setOverflowing(max > 4)
      setAtEnd(el.scrollLeft >= max - 4)
    }
    update()
    el.addEventListener('scroll', update, { passive: true })
    const ro = new ResizeObserver(update)
    ro.observe(el)
    // The content too: it can widen inside a scroller whose own size stays put (tab badges that load late).
    for (const child of el.children) ro.observe(child)
    return () => { el.removeEventListener('scroll', update); ro.disconnect() }
  }, [ref])
  return (
    <div className="relative">
      <div ref={ref} className={`overflow-x-auto ${className}`}>{children}</div>
      {overflowing && !atEnd && (
        <>
          <div aria-hidden className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-white to-transparent" />
          <span className="pointer-events-none absolute bottom-1 right-1 rounded-full bg-black/55 px-2 py-0.5 text-[10px] font-medium text-white md:hidden">Scroll →</span>
        </>
      )}
    </div>
  )
}
