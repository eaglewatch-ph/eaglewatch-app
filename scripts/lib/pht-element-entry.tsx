// scripts/lib/pht-element-entry.tsx — bundled twice by pht-element-hydration.mjs (node: server HTML; browser: check)
import { useEffect } from 'react'
import { renderToString } from 'react-dom/server'
import { createRoot, hydrateRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtTime } from '@/components/datetime/PhtTime'
import type { PhtDateTimeOptions, PhtDateTimePreset } from '@/lib/datetime/pht-datetime'

// A case without `kind` is a <PhtDateTime> case (PR D's cases are unchanged). Values are typed loosely on purpose:
// the null / '' / invalid cases model an untyped boundary, which the components must survive at runtime.
type Common = { title?: string | true; className?: string }
export type ElementCase =
  | (PhtDateTimeOptions & Common & { kind?: 'datetime'; value: string | null; preset: PhtDateTimePreset })
  | (Common & { kind: 'date'; ymd: string | null; instant?: never; month?: never })
  | (Common & { kind: 'date'; instant: string | null; ymd?: never; month?: 'short' | 'long' })
  | (Common & { kind: 'time'; value: string | null; hour12?: boolean })

function renderCase(c: ElementCase) {
  // Spread the case as written (minus `kind`): PhtDate picks its mode by WHICH KEY is present, so the key set must
  // survive — `{ instant: null }` is instant mode, not ymd mode.
  const { kind, ...props } = c
  if (kind === 'date') return <PhtDate {...(props as React.ComponentProps<typeof PhtDate>)} />
  if (kind === 'time') return <PhtTime {...(props as React.ComponentProps<typeof PhtTime>)} />
  return <PhtDateTime {...(props as React.ComponentProps<typeof PhtDateTime>)} />
}
function Cases({ cases, onCommit }: { cases: ElementCase[]; onCommit?: () => void }) {
  useEffect(() => { onCommit?.() }, [onCommit])
  return <div>{cases.map((c, i) => <p key={i} data-case={i}>{renderCase(c)}</p>)}</div>
}
export function serverHtml(cases: ElementCase[]): string { return renderToString(<Cases cases={cases} />) }

const g = globalThis as Record<string, unknown>
/** Independent client render into a detached container — no hydration involved. */
g.__phtClientHtml = (cases: ElementCase[]): string => {
  const host = document.createElement('div')
  const root = createRoot(host)
  flushSync(() => root.render(<Cases cases={cases} />))
  const html = host.innerHTML
  root.unmount()
  return html
}
/** Real hydration over #root; resolves nothing — the page polls window.__phtHydrated. */
g.__phtHydrate = (cases: ElementCase[]) => {
  const w = window as unknown as { __phtRecoverable: string[]; __phtHydrated: boolean }
  w.__phtRecoverable = []
  w.__phtHydrated = false
  hydrateRoot(document.getElementById('root')!, <Cases cases={cases} onCommit={() => { w.__phtHydrated = true }} />, {
    onRecoverableError: (e) => { w.__phtRecoverable.push(String((e as Error)?.message ?? e)) },
    onUncaughtError: (e) => { w.__phtRecoverable.push('uncaught: ' + String((e as Error)?.message ?? e)) },
  })
}
