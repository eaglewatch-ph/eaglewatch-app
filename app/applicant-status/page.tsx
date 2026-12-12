import Image from 'next/image'
import ApplicantStatusForm from './ApplicantStatusForm'

export const metadata = {
  title: 'Check Your Application Status',
}

export default function ApplicantStatusPage() {
  const turnstileSiteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? null

  return (
    <div className="min-h-dvh bg-gray-50 flex flex-col items-center justify-center px-4 py-12">
      {/* Card */}
      <div className="w-full max-w-md bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden">
        {/* Accent bar — thin gold stripe matching Eaglewatch brand */}
        <div className="h-1 w-full bg-gradient-to-r from-amber-500 via-yellow-400 to-amber-500" />

        <div className="px-8 py-8">
          {/* Logo + brand */}
          <div className="flex flex-col items-center text-center mb-8">
            <Image
              src="/logo.png"
              alt="Eaglewatch Security Services"
              width={75}
              height={72}
              className="mb-4 h-[72px] w-auto"
              priority
            />
            <h1 className="text-xl font-bold text-gray-900 tracking-tight">
              Eaglewatch Security Services
            </h1>
            <p className="mt-1 text-sm text-gray-500">
              Applicant Status Checker
            </p>
          </div>

          {/* The interactive form (client component) */}
          <ApplicantStatusForm turnstileSiteKey={turnstileSiteKey} />
        </div>
      </div>

      {/* Footer */}
      <p className="mt-6 text-xs text-gray-400 text-center">
        Eaglewatch Security Services &mdash; For inquiries call{' '}
        <a
          href="tel:+6328479888"
          // tap-ok: inline prose link mid-sentence in the footer ("For
          // inquiries call (02) 847-9888") — sizing it to 44px would break
          // the sentence's flow for no benefit.
          className="underline underline-offset-2 hover:text-gray-600 transition-colors"
        >
          (02) 847-9888
        </a>
      </p>
    </div>
  )
}
