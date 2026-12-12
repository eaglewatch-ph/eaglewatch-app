export function QuoteBlock({ text, lang }: { text: string; lang: "en" | "fil" }) {
  return (
    <blockquote lang={lang} className="border-l-4 border-slate-300 pl-4 text-base italic leading-relaxed text-slate-600">
      {text}
    </blockquote>
  );
}
