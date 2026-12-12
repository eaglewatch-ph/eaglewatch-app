// app/dashboard/settings/SignOutCard.tsx
'use client'

import SignOutMenuItem from '@/components/nav/SignOutMenuItem'

// A card of its own, under the tabs and outside the tabpanel, so it is on
// every tab. The sign-out logic (offline block, queued-reports confirm,
// pre-hydration native submit) is the account menu's own component.
export default function SignOutCard({ userId }: { userId: string }) {
  return (
    <section aria-labelledby="settings-signout-title" className="mt-8 rounded-lg border border-slate-200 bg-white px-4 py-3">
      <h2 id="settings-signout-title" className="text-sm font-semibold text-slate-700 mb-1">Sign out</h2>
      <p className="text-xs text-slate-500 mb-2">End your session on this device.</p>
      <div className="sm:max-w-xs">
        <SignOutMenuItem userId={userId} />
      </div>
    </section>
  )
}
