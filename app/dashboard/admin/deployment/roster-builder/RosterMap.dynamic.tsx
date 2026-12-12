'use client'
import dynamic from 'next/dynamic'
import type { RosterMapProps } from './RosterMap'

const Inner = dynamic(() => import('./RosterMap').then((m) => m.RosterMap), {
  ssr: false,
  loading: () => (
    <div className="grid h-full place-items-center text-sm text-gray-500">Loading map…</div>
  ),
})

export function RosterMapDynamic(props: RosterMapProps) {
  return <Inner {...props} />
}
