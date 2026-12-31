'use client'

// The second poster: the applicant sign-up page (/apply). It carries no secret, so it shows whether or not the
// Wi-Fi password is set. English and Filipino are on the same sheet.

import { useRef } from 'react'
import Image from 'next/image'
import { Printer } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { COPY } from '@/lib/applicants/copy'
import { TAP_MD } from '@/lib/ui/tap-target'
import { printPoster } from './print-poster'

const { en, fil } = COPY

/** The English line, and under it the Filipino one. */
function Both({ text }: { text: 'posterScan' | 'posterAddress' | 'posterNoPhone' }) {
  return (
    <>
      <span className="block font-semibold text-foreground">{en[text]}</span>
      <span lang="fil" className="block text-muted-foreground">{fil[text]}</span>
    </>
  )
}

export default function SignUpQrPanel({ url, svg }: { url: string; svg: string }) {
  const cardRef = useRef<HTMLDivElement>(null)
  return (
    <div className="mx-auto max-w-3xl p-6">
      <div className="no-print mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-foreground">Applicant sign-up</h2>
          <p className="mt-1 text-sm text-muted-foreground">Walk-in applicants scan this to get their number in line.</p>
        </div>
        <Button type="button" onClick={() => printPoster(cardRef.current)} className={TAP_MD}>
          <Printer className="h-4 w-4" /> Print sign-up poster
        </Button>
      </div>

      <div
        ref={cardRef}
        className="print-root mx-auto max-w-lg rounded-2xl border-2 border-foreground bg-card p-8 text-center shadow-sm"
      >
        <Image src="/logo.png" alt="Eagle Watch" width={72} height={72} className="mx-auto object-contain" />
        <h3 className="mt-3 text-2xl font-extrabold tracking-tight text-foreground">{en.posterTitle}</h3>
        <p lang="fil" className="mt-1 text-lg font-semibold text-muted-foreground">{fil.posterTitle}</p>

        <div
          role="img"
          aria-label="QR code for the sign-up page"
          className="mx-auto mt-6 w-64 max-w-full [&_svg]:h-auto [&_svg]:w-full"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
        <p className="mt-4 text-base">
          <Both text="posterScan" />
        </p>

        <p className="mt-6 text-sm">
          <Both text="posterAddress" />
          <span className="mt-1 block font-mono text-base font-semibold break-all text-foreground">{url}</span>
        </p>
        <p className="mt-6 text-base">
          <Both text="posterNoPhone" />
        </p>

        <p className="mt-5 text-xs text-muted-foreground">Eagle Watch Integrated Security Agency, Inc.</p>
      </div>
    </div>
  )
}
