import Link from "next/link";
import { ArrowRight, SquarePen } from "lucide-react";
import { TAP_ALWAYS } from "@/lib/ui/tap-target";

/**
 * A "do it in EagleWatch" button: an internal link (same tab) to the page or form the topic describes.
 * A small tag says who the link is for, so a supervisor reading a guard topic knows a guard won't see it.
 */
export function AppLinkBlock({
  label,
  href,
  tag,
  note,
}: {
  label: string;
  href: string;
  /** Who the link is for ("Supervisors" / "Guards"); omitted when the reader is that audience. */
  tag?: string | null;
  note?: string;
}) {
  return (
    <Link
      href={href}
      data-testid="guide-app-link"
      className={`${TAP_ALWAYS} flex w-full items-center gap-3 rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-3 text-indigo-950 active:bg-indigo-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2`}
    >
      <SquarePen aria-hidden="true" className="h-5 w-5 shrink-0 text-indigo-600" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex flex-wrap items-center gap-2">
          <span className="text-base font-semibold">{label}</span>
          {tag && (
            <span className="rounded-full bg-indigo-100 px-2 py-0.5 text-xs font-medium text-indigo-800">
              {tag}
            </span>
          )}
        </span>
        {note && <span className="text-sm text-slate-600">{note}</span>}
      </span>
      <ArrowRight aria-hidden="true" className="h-5 w-5 shrink-0 text-indigo-600" />
    </Link>
  );
}
