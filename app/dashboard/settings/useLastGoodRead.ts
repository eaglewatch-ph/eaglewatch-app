// app/dashboard/settings/useLastGoodRead.ts
'use client'

import { useEffect, useRef } from 'react'

/**
 * What a Settings section should mount its form with. A good read: `value` as it is. A failed read: the last good value this component saw for the
 * same `scope` (the owner id), so a form that is already mounted stays mounted and keeps the user's draft when a later, background render
 * (the focus refresh) reports a failed read; `null` when there was never a good read for this scope, which is when the Reload panel belongs.
 * (A failed read the form was never mounted over must still show the panel: a form over defaults would save them over the real values.)
 */
export function useLastGoodRead<T>(value: T, failed: boolean, scope: string): T | null {
  const good = useRef<{ scope: string; value: T } | null>(null)
  useEffect(() => { if (!failed) good.current = { scope, value } })
  if (!failed) return value
  return good.current?.scope === scope ? good.current.value : null
}
