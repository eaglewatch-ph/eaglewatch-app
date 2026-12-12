'use client'

import { useSearchParams } from 'next/navigation'
import { useUrlParams } from '@/lib/use-url-params'
import { useRememberedPageSize } from '@/lib/ui/use-remembered-page-size'
import { TAP_SELECT_MD } from '@/lib/ui/tap-target'

const DEFAULT_OPTIONS = [10, 25, 50, 100]

export default function PageSizeSelect({
  value,
  options = DEFAULT_OPTIONS,
  param = 'pageSize',
  pageParam = 'page',
  persistKey,
}: {
  value: number
  options?: number[]
  /** URL param name to write the selected page size to. */
  param?: string
  /** URL param name to reset to page 1 when the size changes. */
  pageParam?: string
  /**
   * Opt-in: remember the chosen page size in localStorage under this exact
   * key and restore it on mount when the URL has no explicit `param` value.
   * Omit (default) to keep today's no-memory behavior — this selector is
   * shared by several unrelated pages, so memory only turns on where a
   * caller explicitly wires a key (mirrors the SA UIR pages' use of the same
   * shared `useRememberedPageSize` hook). Callers should scope the key by
   * page (+ param prefix, if the page has sibling paginated tables) so
   * unrelated pages never collide.
   */
  persistKey?: string
}) {
  const sp = useSearchParams()
  const { writeParams } = useUrlParams()

  useRememberedPageSize(
    persistKey ?? '',
    !!sp?.get(param),
    value,
    (n) => {
      writeParams((next) => {
        next.set(param, String(n))
        next.delete(pageParam)
      })
    },
    { enabled: !!persistKey, options },
  )

  return (
    <select
      value={value}
      onChange={(e) => {
        // scroll:false keeps the viewport where it is (the pager sits at the
        // bottom of a long table — jumping to top is jarring).
        writeParams((next) => {
          next.set(param, e.target.value)
          next.delete(pageParam)
        }, { push: true })
      }}
      className={`border border-gray-300 rounded-md px-2 py-1 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_SELECT_MD}`}
    >
      {options.map((n) => (
        <option key={n} value={n}>{n}</option>
      ))}
    </select>
  )
}
