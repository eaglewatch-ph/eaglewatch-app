// components/sa-home/HeadSaChip.tsx
// "Head SA · <client>" badge, one per client the SA heads. Server-safe on purpose (no hooks, no
// 'use client', no server-only imports): it renders on the SA home AND inside client components on
// admin pages (Supervisors tab, employee profile header). A plain span — no live region, it never
// changes after render.
//
// `inactive` is the admin-only "this grant exists but has no effect" variant (the employee is not an
// SA, or is permanently out): greyed, with the same wording the Clients head-SA editor warns with.
export function HeadSaChip({ clientNames, inactive = false }: { clientNames: string[]; inactive?: boolean }) {
  if (clientNames.length === 0) return null
  return (
    <>
      {clientNames.map((name) => (
        <span
          key={name}
          title={inactive ? 'Not active — no effect' : undefined}
          className={
            inactive
              ? 'shrink-0 rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-500'
              : 'shrink-0 rounded-full bg-indigo-100 px-2 py-0.5 text-xs font-medium text-indigo-700'
          }
        >
          {`Head SA · ${name}`}
        </span>
      ))}
    </>
  )
}
