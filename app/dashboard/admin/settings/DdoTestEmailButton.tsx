'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { sendTestDdoEmail } from '@/app/dashboard/admin/materials/duty-detail-order/actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export default function DdoTestEmailButton({ disabled }: { disabled?: boolean }) {
  const [email, setEmail] = useState('')
  const [pending, start] = useTransition()
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <input
        type="email"
        aria-label="Test recipient email address"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        placeholder="you@example.com"
        disabled={disabled || pending}
        className={cn(TAP_MD, 'rounded-md border border-gray-300 px-2 py-1 text-base md:text-sm disabled:opacity-50')}
      />
      <button
        type="button"
        disabled={disabled || pending || !email.trim()}
        onClick={() =>
          start(async () => {
            const res = await sendTestDdoEmail(email.trim())
            if (!res.ok) { toast.error(res.error); return }
            if (res.status === 'disabled') toast.message('Email is off in this environment — nothing was sent (dry run).', { duration: 8000 })
            else toast.success(`Test DDO email sent to ${email.trim()}.`)
          })
        }
        className={cn(TAP_MD, 'rounded-md border border-emerald-600 px-2.5 py-1 text-sm font-medium text-emerald-700 hover:bg-emerald-50 disabled:opacity-50')}
      >
        {pending ? 'Sending…' : 'Send test DDO email'}
      </button>
    </div>
  )
}
