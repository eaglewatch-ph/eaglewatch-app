'use client'

import { useState, useRef, useLayoutEffect } from 'react'

export function ExpandableBody({
  text,
  className,
}: {
  text: string
  className?: string
}) {
  const [expanded, setExpanded] = useState(false)
  // Whether the clamped paragraph actually overflows its 2 lines. Measured from
  // the DOM (not guessed from text length) so "Read more" only appears when
  // there is genuinely hidden text — char count is a poor proxy, since a long
  // string can still wrap within 2 lines at a wide container width.
  const [isClamped, setIsClamped] = useState(false)
  const pRef = useRef<HTMLParagraphElement>(null)
  // Latest `expanded` for the observer callback without re-subscribing.
  const expandedRef = useRef(expanded)
  expandedRef.current = expanded

  useLayoutEffect(() => {
    const el = pRef.current
    if (!el) return
    const measure = () => {
      // Only meaningful while clamped; when expanded the paragraph is unclamped
      // so heights match — keep the last clamped measurement so "Read less" stays.
      if (expandedRef.current) return
      setIsClamped(el.scrollHeight > el.clientHeight + 1)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [text])

  return (
    <div>
      <p className={[className, 'whitespace-pre-line', !expanded ? 'line-clamp-2' : ''].filter(Boolean).join(' ')} ref={pRef}>
        {text}
      </p>
      {isClamped && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); setExpanded((p) => !p) }}
          className="inline-flex items-center min-h-11 py-2 text-xs font-medium text-blue-600 hover:underline mt-0.5"
        >
          {expanded ? 'Read less' : 'Read more'}
        </button>
      )}
    </div>
  )
}
