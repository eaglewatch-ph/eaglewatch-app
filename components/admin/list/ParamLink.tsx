'use client'
// A filter link that keeps a change still loading. A plain <Link href> is built from the last rendered params, so it drops
// that change (lib/use-url-params.ts). This one writes through writeParams on a plain click; its href stays real, so
// middle-click, "copy link" and a page without JS still work.
import type { ComponentProps } from 'react'
import Link from 'next/link'
import { useUrlParams } from '@/lib/use-url-params'

type Props = Omit<ComponentProps<typeof Link>, 'href' | 'onNavigate' | 'scroll'> & {
  /** Applied to the pending query, on render (for the href) and again on click. */
  mutate: (sp: URLSearchParams) => void
  /** Scroll to the top, as an ordinary navigation does. */
  scroll?: boolean
}

export default function ParamLink({ mutate, scroll = false, ...rest }: Props) {
  const { writeParams, hrefWith } = useUrlParams()
  return (
    // tap-ok: a pass-through; each call site puts its TAP_* constant in `className`.
    <Link
      {...rest}
      href={hrefWith(mutate)}
      scroll={scroll}
      onNavigate={(e) => {
        e.preventDefault()
        writeParams(mutate, { push: true, scroll })
      }}
    />
  )
}
