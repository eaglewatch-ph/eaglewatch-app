import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { TAP_ALWAYS } from "@/lib/ui/tap-target";

const GUIDE_PATH = "/dashboard/reports/guard/guide";

/**
 * A link to another topic of the guide: same tab, no "external" icon. `query` is the preview query
 * (`?audience=guard` while an admin previews as a guard) so the preview sticks, like the index and topic list.
 * `href` overrides the destination (the offline reader jumps within its own page) and then renders a plain anchor: a Next Link
 * would route through the App Router (pushState), which fires neither hashchange nor popstate, so the reader would not follow.
 */
const CLASS = `${TAP_ALWAYS} inline-flex w-fit items-center gap-1 text-base font-semibold text-blue-700 underline-offset-2 hover:underline active:text-blue-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2`;

export function TopicLinkBlock({ label, sectionId, query, href }: { label: string; sectionId: string; query: string; href?: string }) {
  const inner = (
    <>
      <span>{label}</span>
      <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0" />
    </>
  );
  if (href !== undefined) {
    return (
      <a href={href} data-testid="guide-topic-link" className={CLASS}>
        {inner}
      </a>
    );
  }
  return (
    <Link href={`${GUIDE_PATH}/${sectionId}${query}`} data-testid="guide-topic-link" className={CLASS}>
      {inner}
    </Link>
  );
}
