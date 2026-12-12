// components/dashboard/cards/LackingRelieversCard.tsx
'use client'
import { useEffect, useRef, useState, useTransition } from 'react'
import { CardShell } from '../CardShell'
import { CardItemList } from '../CardItemList'
import { CardLoadingSkeleton } from '../CardLoadingSkeleton'
import { CardExportMenu } from '../CardExportMenu'
import {
  getLackingRelieversData,
  type RelieverRatioMode,
} from '@/lib/dashboard/actions/lacking-relievers'
import { todayPHT } from '@/lib/datetime/pht'
import { actionFailureText, loadFailedText } from '@/lib/ui/failure-text'
import type { CardData } from '@/lib/dashboard/types'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { whenStreamSettled } from '@/lib/ui/stream-settled'

const MODES: { value: RelieverRatioMode; label: string; aria: string }[] = [
  { value: 'default', label: 'Default', aria: 'Use the masterlist-configured reliever ratio per detachment' },
  { value: 4, label: '4:1', aria: 'Override to 4 regular guards per reliever' },
  { value: 6, label: '6:1', aria: 'Override to 6 regular guards per reliever' },
]

function titleFor(mode: RelieverRatioMode): string {
  if (mode === 'default') return 'Lacking Relievers — Work-Rest Ratio Default'
  return `Lacking Relievers — ${mode}:1`
}

// data.items shape: name = "detachment - ratio", subText = client, rightLabel = "gap / required"
type Item = { id: string; name: string; subText?: string; rightLabel?: string }

const csvColumns: ColumnDef<Item>[] = [
  { label: 'Detachment', field: 'name' },
  { label: 'Client', field: 'subText' },
  { label: 'Lacking / Required', field: 'rightLabel' },
]

export function LackingRelieversCard() {
  const [mode, setMode] = useState<RelieverRatioMode>('default')
  const [data, setData] = useState<CardData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  // True only while the page-load request is parked behind the stream. Not a
  // transition: an async transition held open for up to 10 s keeps every other
  // router update on the page entangled behind it (lib/ui/stream-settled.ts).
  const [waiting, setWaiting] = useState(false)
  // Set by the first mode the USER picks; only the mount request defers.
  const userPickedRef = useRef(false)

  // Ref tracks the latest mode the user picked. Any in-flight fetch whose
  // response.ratioMode doesn't match this ref at completion time is dropped.
  // Guards against stale-fetch races AND React strict mode double-fires
  // without depending on closure-scoped cancellation flags.
  const latestModeRef = useRef<RelieverRatioMode>(mode)

  useEffect(() => {
    latestModeRef.current = mode
    // Clear data immediately so the user sees the loading skeleton instead
    // of the previous mode's rows while the new fetch is in flight.
    setData(null)
    setError(null)
    const dispatch = () => startTransition(async () => {
      try {
        // The user switched while this request was parked: never send it.
        if (latestModeRef.current !== mode) return
        const res = await getLackingRelieversData(mode)
        if (res.ratioMode !== latestModeRef.current) {
          // User switched again while we were fetching; drop this result.
          return
        }
        setData(res.card)
      } catch (e) {
        if (latestModeRef.current !== mode) return
        setError(actionFailureText(e, loadFailedText('this card')))
      }
    })
    if (userPickedRef.current) {
      // A mode the user picked: they are looking at a settled page. Never wait.
      setWaiting(false)
      dispatch()
      return
    }
    // The mount request: not before the page has finished streaming in
    // (lib/ui/stream-settled.ts). The wait is outside the transition.
    setWaiting(true)
    void whenStreamSettled().then(() => {
      if (latestModeRef.current !== mode) return
      setWaiting(false)
      dispatch()
    })
  }, [mode])

  if (error) {
    // Bubble up to the per-card CardErrorBoundary by throwing during render.
    throw new Error(error)
  }

  return (
    <CardShell
      cardKey="lacking-relievers"
      title={titleFor(mode)}
      subtitle="Snapshot today · top 10 detachments · vs demand chart · ≥20 = red"
      heroNum={data?.heroNum ?? '—'}
      severity={data?.severity ?? 'ok'}
      viewAllHref={data?.viewAllHref}
      viewAllLabel="Open demand chart →"
      asOfMs={data?.asOfMs}
      menuSlot={
        data ? (
          <CardExportMenu
            label={titleFor(mode)}
            filename={`lacking-relievers-${todayPHT()}.csv`}
            rows={data.items}
            columns={csvColumns}
          />
        ) : undefined
      }
      spanCols={2}
    >
      <div
        role="tablist"
        aria-label="Reliever ratio"
        className="flex items-center gap-1 mb-2 bg-gray-100 rounded-md p-0.5 w-fit"
      >
        {MODES.map((m) => {
          const active = mode === m.value
          return (
            <button
              key={String(m.value)}
              type="button"
              role="tab"
              aria-selected={active}
              aria-label={m.aria}
              onClick={() => {
                if (mode === m.value) return  // no-op when re-clicking active
                userPickedRef.current = true
                setMode(m.value)
              }}
              className={`text-[11px] px-2.5 py-0.5 rounded transition-colors ${TAP_MD} ${
                active
                  ? 'bg-white text-gray-900 shadow-sm font-semibold'
                  : 'text-gray-600 hover:text-gray-900'
              }`}
            >
              {m.label}
            </button>
          )
        })}
        {(pending || waiting) && (
          <span aria-hidden="true" className="text-[10px] text-gray-400 pl-1">…</span>
        )}
      </div>
      {data ? (
        <CardItemList
          items={data.items}
          emptyMessage={data.emptyMessage ?? 'Empty.'}
          maxVisible={10}
        />
      ) : (
        <CardLoadingSkeleton rows={3} />
      )}
    </CardShell>
  )
}
