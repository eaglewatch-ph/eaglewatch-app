// lib/offline/queued-toast.ts
// One place for the offline-queue toast copy (spec §4.6 / §8). `sonner`'s
// <Toaster/> is already mounted in app/dashboard/layout.tsx.

import { toast } from 'sonner'

export function showQueuedToast(): void {
  toast.success("Saved on this phone — it'll send automatically when you're back online.", {
    duration: 6000,
  })
}

/** Quiet (neutral) toast for a queued report the server already had. */
export function showQueueNoteToast(note: string): void {
  toast(note, { duration: 6000 })
}

export function showSentToast(count = 1): void {
  toast.success(count === 1 ? '1 report sent.' : `${count} reports sent.`)
}
