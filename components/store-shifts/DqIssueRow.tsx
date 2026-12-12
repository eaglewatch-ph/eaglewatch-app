// One data-quality line on the Store Shifts dashboards (McDo + Planet Sports), so the two lists can't drift.
import type { ReactNode } from 'react'
import Link from 'next/link'

const Dot = ({ mdOnly = false }: { mdOnly?: boolean }) => (
  <span className={mdOnly ? 'hidden text-gray-400 md:inline' : 'text-gray-400'} aria-hidden="true">·</span>
)

export default function DqIssueRow(props: {
  store: string
  storeHref: string
  region: string
  detail: string
  manhourHref: string | null
  sa: ReactNode
  fix: ReactNode
}) {
  return (
    <li className="flex flex-wrap items-center gap-x-2 gap-y-0 text-sm text-gray-700">
      <Link href={props.storeHref} className="font-medium text-blue-700 hover:underline">{props.store}</Link>
      <Dot />
      <span className="text-gray-500">{props.region}</span>
      <Dot />
      <span>{props.detail}</span>
      {props.manhourHref && (
        <>
          <Dot />
          <Link href={props.manhourHref} className="text-xs text-blue-600 hover:underline">Manhour Deviation</Link>
        </>
      )}
      {/* The SA name + filter control and the Fix button are 44px phone tap targets: on a phone they sit on their own
          line under the text (an inline box that tall would split the sentence); from md up they are inline again,
          after a separator. */}
      <Dot mdOnly />
      <span className="flex basis-full flex-wrap items-center gap-2 md:basis-auto">{props.sa}{props.fix}</span>
    </li>
  )
}
