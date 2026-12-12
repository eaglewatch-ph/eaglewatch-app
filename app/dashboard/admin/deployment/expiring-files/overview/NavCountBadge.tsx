// app/dashboard/admin/deployment/expiring-files/overview/NavCountBadge.tsx
//
// The small live count on a jump-nav chip. `count` is the already-formatted figure of the matching headline tile, or null when that read failed:
// null renders NOTHING (the chip keeps just its label), never "0" — a failed read must not look like a clean bill of health. Pure markup, so it
// can be a Suspense'd server slot's output or rendered directly in a test.

export default function NavCountBadge({ count }: { count: string | null }) {
  if (count == null) return null
  return (
    // Plain 12-px count text, like the page tabs' counts. aria-hidden would hide the number from a screen reader; instead the visually-separated count reads as part of the link name ("Monthly history 4,212").
    <span data-testid="nav-count" data-slot="tab-count" className="ml-1.5 text-xs font-medium tabular-nums">
      {count}
    </span>
  )
}
