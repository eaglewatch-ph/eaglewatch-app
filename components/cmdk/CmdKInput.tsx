// components/cmdk/CmdKInput.tsx
'use client'

import { useEffect, useState } from 'react'
import { CommandInput } from '@/components/ui/command'
import { useCmdK } from './CmdKProvider'
import { useIsNarrowViewport } from '@/lib/ui/platform'

export function CmdKInput({
  onChange,
}: { onChange: (input: string, commandMode: boolean) => void }) {
  const { entitySearch, entityMode } = useCmdK()
  const [value, setValue] = useState('')
  // Phones get a short placeholder (the long one is clipped). The server snapshot is the wide wording, so
  // hydration agrees; the accessible name is pinned by aria-label below so it does not vary with the width.
  const narrow = useIsNarrowViewport()

  useEffect(() => {
    const commandMode = value.startsWith('>')
    const trimmed = commandMode ? value.slice(1).trimStart() : value
    onChange(trimmed, commandMode)
  }, [value, onChange])

  return (
    <CommandInput
      value={value}
      onValueChange={setValue}
      aria-label={!entitySearch ? 'Search pages or type > for actions' : 'Search or type > for commands'}
      placeholder={
        !entitySearch
          ? narrow ? 'Search pages…' : 'Search pages, or type > for actions…'
          : entityMode === 'portal'
            ? narrow ? 'Search people, sites, pages…' : 'Search people, sites, pages, or type > for commands…'
            : narrow ? 'Search people, detachments, pages…' : 'Search people, detachments, pages, or type > for commands…'
      }
    />
  )
}
