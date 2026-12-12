import { Info, OctagonAlert, TriangleAlert, type LucideIcon } from "lucide-react";
import type { Tone } from "@/lib/guard-guide/guard-guide";

const TONE_CLASS: Record<Tone, string> = {
  info: "border-sky-300 bg-sky-50 text-sky-950",
  warning: "border-amber-300 bg-amber-50 text-amber-950",
  danger: "border-red-300 bg-red-50 text-red-950",
};

// Tone is also carried by an icon and a spoken prefix, so it never rests on colour alone.
const TONE_ICON: Record<Tone, LucideIcon> = { info: Info, warning: TriangleAlert, danger: OctagonAlert };
const TONE_PREFIX: Record<Tone, string> = { info: "Note:", warning: "Warning:", danger: "Important:" };

export function CalloutBlock({ tone, title, text }: { tone: Tone; title?: string; text: string }) {
  const Icon = TONE_ICON[tone];
  return (
    <div
      role="note"
      data-tone={tone}
      className={`flex gap-3 rounded-xl border-l-4 p-4 text-base leading-relaxed ${TONE_CLASS[tone]}`}
    >
      <Icon aria-hidden="true" className="mt-1 h-5 w-5 shrink-0" />
      <div className="min-w-0">
        <span className="sr-only">{TONE_PREFIX[tone]} </span>
        {title && <p className="mb-1 font-semibold">{title}</p>}
        <p className="whitespace-pre-line">{text}</p>
      </div>
    </div>
  );
}
