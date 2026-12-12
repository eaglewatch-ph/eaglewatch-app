// "Find all missing homes on map": the costly bulk lookup (up to 100 Google calls a click) behind a confirm, as an outline button (never the navy action).
'use client'

import { useRef, useState } from 'react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function FindAllOnMapButton({ label, busy, disabled, onConfirm }: {
  label: string
  busy: boolean
  disabled: boolean
  onConfirm: () => void
}) {
  const [open, setOpen] = useState(false)
  const answered = useRef(false)
  return (
    <>
      <Button type="button" variant="outline" className={TAP_MD} disabled={busy || disabled} onClick={() => { answered.current = false; setOpen(true) }}>
        {busy ? 'Finding…' : label}
      </Button>
      <ConfirmActionDialog
        open={open}
        onOpenChange={setOpen}
        title="Find all missing homes on map?"
        description="Looks up the home address of every guard who has a city on file but no map location yet: up to 100 map lookups in one go, and each one is a paid call."
        confirmLabel="Find on map"
        // The dialog stays clickable through its close animation: a second click of a double-click must not start a second paid run.
        onConfirm={() => { if (answered.current || busy) return; answered.current = true; setOpen(false); onConfirm() }}
      />
    </>
  )
}
