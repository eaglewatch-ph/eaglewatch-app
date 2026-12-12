'use client'
import { useEffect, useState } from 'react'
import { fetchOptionList } from '@/lib/option-lists/actions'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import type { OptionListKey } from '@/lib/option-lists/registry'
import type { ManagedOption, OptionListPerms } from '@/lib/option-lists/types'

const NONE: OptionListPerms = { canAdd: false, canManage: false }
// A REJECTED fetch (deploy invalidated the action id, network drop): fixed copy, never the exception's message.
const LOAD_FAILED = 'Couldn’t load the list — try again.'

/** Lazy list for forms that mount on demand (no page-level prop threading). */
export function useOptionList(listKey: OptionListKey) {
  const [state, setState] = useState<{ options: ManagedOption[]; perms: OptionListPerms; loading: boolean; error: string | null }>(
    { options: [], perms: NONE, loading: true, error: null })
  useEffect(() => {
    let live = true
    // A new key is a different list: drop the old one (its options AND its perms) and show loading again,
    // never list A's entries and manage rights under list B. On first mount this is a no-op (same state back).
    setState((s) => (s.loading && s.error === null && s.options.length === 0 && s.perms === NONE ? s : { options: [], perms: NONE, loading: true, error: null }))
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled().then(() => (live ? fetchOptionList(listKey) : null)).then(
      (r) => { if (live && r) setState(r.ok ? { options: r.options, perms: r.perms, loading: false, error: null } : { options: [], perms: NONE, loading: false, error: r.error }) },
      (e) => {
        if (isNextRedirect(e)) return // navigating away
        addBreadcrumbLazy('action.rejected', 'option-lists:fetch')
        if (live) setState({ options: [], perms: NONE, loading: false, error: actionFailureText(e, LOAD_FAILED) })
      },
    )
    return () => { live = false }
  }, [listKey])
  return state
}
