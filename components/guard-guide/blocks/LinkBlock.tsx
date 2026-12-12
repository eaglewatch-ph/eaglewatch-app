import { ExternalLink } from "lucide-react";
import { TAP_ALWAYS } from "@/lib/ui/tap-target";

export function LinkBlock({ label, href }: { label: string; href: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={`${TAP_ALWAYS} inline-flex w-full items-center justify-between gap-2 rounded-lg border border-slate-300 px-4 text-sm font-semibold text-slate-800 active:bg-slate-100`}
    >
      <span>{label}</span>
      <ExternalLink aria-hidden="true" className="h-4 w-4 shrink-0" />
    </a>
  );
}
