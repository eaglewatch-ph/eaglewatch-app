// Wires the copy flow for any surface: resolve the UIR (fetch if the caller
// only has summary columns), write to the clipboard, and toast. `getUir` is
// supplied by the caller so each surface controls whether a fetch is needed
// (the drawer already has the data; a queue row fetches the narrative).
'use client'

import { useCallback, useState } from 'react'
import { toast } from 'sonner'
import { copyUir, uirDeepLink } from './copy-uir'
import type { UirForCopy } from './format-uir-copy'

export function useUirCopy({ id, getUir }: { id: string; getUir: () => Promise<UirForCopy> }) {
  const [busy, setBusy] = useState(false)

  const run = useCallback(
    async (mode: 'text' | 'email') => {
      setBusy(true)
      try {
        const uir = await getUir()
        await copyUir(uir, mode)
        toast.success(mode === 'email' ? 'UIR copied for email.' : 'UIR copied to clipboard.')
      } catch {
        toast.error('Copy failed. Your browser may block clipboard access.')
      } finally {
        setBusy(false)
      }
    },
    [getUir],
  )

  const copyText = useCallback(() => run('text'), [run])
  const copyEmail = useCallback(() => run('email'), [run])
  const copyLink = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(uirDeepLink(id))
      toast.success('Link copied.')
    } catch {
      toast.error('Copy failed. Your browser may block clipboard access.')
    }
  }, [id])

  return { copyText, copyEmail, copyLink, busy }
}
