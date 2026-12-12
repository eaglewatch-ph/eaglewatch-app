'use client'

import { useState } from 'react'
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const PAGE_SIZE = 25
const TONES: Record<string, string> = {
  green: 'border-green-200 bg-green-50/50',
  amber: 'border-amber-200 bg-amber-50/50',
  blue: 'border-blue-200 bg-blue-50/50',
  red: 'border-red-200 bg-red-50/50',
  gray: 'border-gray-200 bg-gray-50/50',
}

export type BucketRow = { key: string; cells: string[]; href?: string }

export default function BucketSection(props: {
  title: string
  tone: keyof typeof TONES
  columns: string[]
  rows: BucketRow[]
}) {
  const [page, setPage] = useState(0)
  const pages = Math.max(1, Math.ceil(props.rows.length / PAGE_SIZE))
  const slice = props.rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)

  return (
    <details className={`rounded-lg border ${TONES[props.tone]}`} open={props.rows.length > 0 && props.rows.length <= 50}>
      <summary className="cursor-pointer select-none px-4 py-2 text-sm font-medium">{props.title}</summary>
      {props.rows.length === 0 ? (
        <p className="px-4 pb-3 text-sm text-gray-500">Empty.</p>
      ) : (
        <div className="overflow-x-auto px-4 pb-3">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b text-gray-500">
                {props.columns.map((c) => <th key={c} className="py-1.5 pr-3 font-medium">{c}</th>)}
              </tr>
            </thead>
            <tbody>
              {slice.map((r) => (
                <tr key={r.key} className="border-b border-gray-100 align-top">
                  {r.cells.map((cell, i) => (
                    <td key={i} className="py-1.5 pr-3">
                      {i === 1 && r.href ? (
                        <Link href={r.href} target="_blank" className={cn(TAP_MD, 'inline-flex items-center text-blue-700 underline')}>{cell}</Link>
                      ) : cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {pages > 1 && (
            <div className="mt-2 flex items-center gap-2 text-xs">
              <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)} className={cn(TAP_MD, 'rounded border px-2 py-0.5 disabled:opacity-40')}>Prev</button>
              <span>Page {page + 1} / {pages}</span>
              <button type="button" disabled={page >= pages - 1} onClick={() => setPage(page + 1)} className={cn(TAP_MD, 'rounded border px-2 py-0.5 disabled:opacity-40')}>Next</button>
            </div>
          )}
        </div>
      )}
    </details>
  )
}
