// app/dashboard/admin/settings/admin-classifications/AddAdminDialog.tsx
//
// "+ Add admin" — search any non-admin profile (e.g. a fresh office-staff
// Google sign-up) and promote it to admin. Picking a result hands it back to
// UsersTab, which opens the existing UserEditSheet for the new admin. Saving
// there grants the roles + activates the account (no guard code needed).

'use client'

import { useEffect, useState, useTransition } from 'react'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogTrigger,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { searchPromotableUsers, type PromotableUser } from './actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

type Props = {
  disabled?: boolean
  onPick: (user: PromotableUser) => void
}

export default function AddAdminDialog({ disabled, onPick }: Props) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<PromotableUser[]>([])
  const [searched, setSearched] = useState(false)
  const [pending, startTransition] = useTransition()

  // Debounced server search. Clears results below the 2-char floor the action
  // enforces, so the empty-state copy stays accurate.
  useEffect(() => {
    const q = query.trim()
    if (q.length < 2) { setResults([]); setSearched(false); return }
    const t = setTimeout(() => {
      startTransition(async () => {
        const rows = await searchPromotableUsers(q)
        setResults(rows)
        setSearched(true)
      })
    }, 250)
    return () => clearTimeout(t)
  }, [query])

  // Reset on close so the next open starts clean.
  useEffect(() => {
    if (!open) { setQuery(''); setResults([]); setSearched(false) }
  }, [open])

  function pick(u: PromotableUser) {
    setOpen(false)
    onPick(u)
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" disabled={disabled} className={TAP_MD}>+ Add admin</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add admin</DialogTitle>
          <DialogDescription>
            Search any account by name or email, then pick one to grant admin access.
            Office-staff accounts need no guard code.
          </DialogDescription>
        </DialogHeader>

        <Input
          autoFocus
          placeholder="Search name or email…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className={TAP_MD}
        />

        <div className="mt-2 max-h-72 overflow-y-auto rounded-md border border-gray-200 divide-y divide-gray-100">
          {query.trim().length < 2 ? (
            <p className="px-3 py-6 text-center text-sm text-gray-400">Type at least 2 characters.</p>
          ) : pending ? (
            <p className="px-3 py-6 text-center text-sm text-gray-400">Searching…</p>
          ) : results.length === 0 ? (
            <p className="px-3 py-6 text-center text-sm text-gray-400">
              {searched ? 'No matching non-admin accounts.' : 'Searching…'}
            </p>
          ) : (
            results.map((u) => (
              <button
                key={u.id}
                type="button"
                onClick={() => pick(u)}
                className={cn(TAP_MD, 'w-full text-left px-3 py-2 hover:bg-blue-50 transition-colors')}
              >
                <span className="block text-sm font-medium text-gray-900">{u.fullName}</span>
                <span className="block text-xs text-gray-500">{u.email}</span>
              </button>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
