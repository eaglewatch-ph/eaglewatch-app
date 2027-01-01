// The sheet on screen, from a draft or a saved order: the same content as the PDF. `sinceSlot` replaces the "Supervisor
// since" cell of a line, for editing it before saving.
import Image from 'next/image'
import type { ReactNode } from 'react'
import { amountText } from '@/lib/promotion-order/amount'
import { formatShortDate } from '@/lib/promotion-order/format-pure'
import { SHEET_BODY, SHEET_EMAIL, SHEET_TITLE, sheetData, signatureRows, type SheetData } from '@/lib/promotion-order/sheet'
import type { OrderDraft, PrintedLine, SavedOrder } from '@/lib/promotion-order/types'

function Signatures({ signatures }: { signatures: SheetData['signatures'] }) {
  return signatures.map((s, i) => (
    <div key={i}>
      <p className="mb-8 text-[10px] font-bold uppercase tracking-wide text-slate-600">{s.roleLabel}:</p>
      <div className="border-b border-slate-900" />
      <p className="mt-1 font-bold">{s.name}</p>
      <p className="text-[10px] text-slate-600">{s.title}</p>
    </div>
  ))
}

export function OrderSheet({ order, sinceSlot }: { order: OrderDraft | SavedOrder; sinceSlot?: (line: PrintedLine) => ReactNode }) {
  const data = sheetData(order)
  const { review, approval } = signatureRows(data.signatures)
  const card = [['Detachment', data.header.siteNames.join(' / ')], ['Location', data.header.location], ['Date', data.header.dateText]]
  return (
    <article className="relative mx-auto max-w-[800px] bg-white p-3 text-[12px] leading-[1.55] text-black shadow">
      <div className="border border-slate-300 px-4 py-6 sm:px-10">
        <header className="border-b border-slate-300 pb-3">
          <Image src="/letterhead-banner.png" alt="Eaglewatch Security Services" width={2804} height={306} className="h-auto w-full" />
          <p className="mt-1 text-center text-[10px] text-slate-600">{SHEET_EMAIL}</p>
        </header>
        <div className="mt-1 border-t border-slate-900" aria-hidden />
        {data.number && <p className="mt-2 text-right text-2xl font-bold">{data.number}</p>}
        <h2 className="my-3 text-center text-[15px] font-extrabold">
          <span className="border-b-2 border-slate-900 pb-1">{SHEET_TITLE}</span>
        </h2>
        <dl className="mb-3 divide-y divide-slate-200 rounded-md border border-slate-200 bg-slate-50">
          {card.map(([label, value]) => (
            <div key={label} className="flex gap-2 px-3 py-1.5">
              <dt className="w-24 shrink-0 font-bold text-slate-600">{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <p className="mb-3 text-justify">{SHEET_BODY}</p>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse border-b border-slate-900 text-left">
            <thead>
              <tr className="border-b-2 border-slate-900 bg-slate-100 text-[10px] uppercase tracking-wide">
                {['#', 'Name', 'Position', 'Supervisor since', 'In this position since'].map((h) => (
                  <th key={h} className="px-2 py-1.5 font-bold">{h}</th>
                ))}
                <th className="px-2 py-1.5 text-right font-bold">Allowance</th>
              </tr>
            </thead>
            <tbody>
              {data.lines.map((l, i) => (
                <tr key={l.printNo} className="even:bg-slate-50">
                  <td className="px-2 py-1 tabular-nums text-slate-500">{i + 1}</td>
                  <td className="px-2 py-1">
                    {l.name}
                    {l.siteName && <span className="block text-[10px] text-slate-500">{l.siteName}</span>}
                  </td>
                  <td className="px-2 py-1">{l.label}</td>
                  <td className="px-2 py-1 tabular-nums">{sinceSlot ? sinceSlot(l) : formatShortDate(l.supervisorSince)}</td>
                  <td className="px-2 py-1 tabular-nums">{formatShortDate(l.positionSince)}</td>
                  <td className="px-2 py-1 text-right tabular-nums">{amountText(l.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="mt-10 grid grid-cols-3 gap-4"><Signatures signatures={review} /></div>
        <div className="ml-auto mt-5 grid w-2/3 grid-cols-2 gap-4"><Signatures signatures={approval} /></div>
        <footer className="mt-4 flex justify-between border-t border-slate-200 pt-1 text-[10px] text-slate-500">
          <p><span className="block font-bold uppercase tracking-wide">Official — Internal Use Only</span>Generated {data.header.generatedAt}</p>
          <p className="self-end font-mono">{data.number}</p>
        </footer>
      </div>
      {data.cancelled && (
        <p className="pointer-events-none absolute inset-x-0 top-1/2 -rotate-[35deg] text-center text-7xl font-bold text-red-700/25">CANCELLED</p>
      )}
    </article>
  )
}
