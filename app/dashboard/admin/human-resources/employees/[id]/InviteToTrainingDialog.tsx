'use client'
import { useState, useTransition } from 'react'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { sendTrainingInvite } from '@/app/dashboard/admin/training/invite-actions'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function InviteToTrainingDialog({
  open, onOpenChange, employeeId, employeeName, defaultEmail,
}: {
  open: boolean; onOpenChange: (v: boolean) => void
  employeeId: string; employeeName: string; defaultEmail: string | null
}) {
  const [email, setEmail] = useState(defaultEmail ?? '')
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [pending, start] = useTransition()

  function submit() {
    setMsg(null)
    start(async () => {
      const r = await sendTrainingInvite(employeeId, email)
      setMsg(r.ok ? { kind: 'ok', text: `Invite sent to ${email}.` } : { kind: 'err', text: r.error })
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader><DialogTitle>Invite {employeeName} to training</DialogTitle></DialogHeader>
        <p className="text-sm text-muted-foreground">
          Sends a passwordless email link (and a 6-digit code). On first sign-in the account auto-links to this guard.
        </p>
        <div className="grid gap-2 py-2">
          <Label htmlFor="invite-email">Guard email</Label>
          <Input id="invite-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="guard@example.com" className={TAP_MD} />
        </div>
        {msg && <p className={`text-sm ${msg.kind === 'ok' ? 'text-green-600' : 'text-red-600'}`}>{msg.text}</p>}
        <DialogFooter>
          <Button variant="outline" className={TAP_MD} onClick={() => onOpenChange(false)} disabled={pending}>Close</Button>
          <Button className={TAP_MD} onClick={submit} disabled={pending || !email.includes('@')}>{pending ? 'Sending…' : 'Send invite'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
